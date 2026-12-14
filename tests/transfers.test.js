import { describe, expect, it, vi, afterEach } from 'vitest';
import { PART, transfer } from '../src/transfers/engine.js';
import { routes, storageClient } from '../src/transfers/transport.js';

const digest = '00'.repeat(32);
function fixture() {
  const job = { size: PART + 1, name: 'show.mp3', digest, id: 'm', object: 'o' };
  const file = { size: job.size, name: job.name, slice: (a,b) => ({ size: Math.min(b,job.size) - a }) };
  const session = { object_id: 'o', size_bytes: job.size, part_bytes: PART, state: 'uploading',
    sha256_hex: digest, parts: [{part_number:1, size_bytes:PART, sha256_hex:digest}] };
  const api = {
    capability: async () => ({ready:true, part_bytes:PART, max_bytes:5 * 1024 ** 3}),
    status: vi.fn(async () => session),
    put: vi.fn(), complete: vi.fn(async () => ({...session,state:'completed'})),
  };
  const args = { job, file, api, hash: async () => ({digest, parts:[digest,digest]}),
    signal: new AbortController().signal, save: async patch => Object.assign(job, patch) };
  return { job, api, args, session };
}

describe('multipart transfers', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('binds PG channels and Core resource rows independently', () => {
    const ctx = { workspaceId:'w', options:{appNpub:'a'} };
    expect(routes({...ctx,pg:true},{channel:'c'}).base).toBe('/api/v4/flightdeck-pg/workspaces/w/channels/c/objects');
    expect(routes(ctx,{table:'t',key:'a/b'})).toEqual({
      base:'/api/v5/workspaces/w/apps/a/tables/t/rows/a%2Fb/objects',capabilities:'/api/v5/workspaces/w/capabilities',
    });
    expect(() => routes(ctx,{channel:'c'})).toThrow();
  });
  it('reconciles a lost final response without publishing or putting twice', async () => {
    const {api,args,job,session} = fixture();
    api.complete.mockRejectedValueOnce(new TypeError());
    await expect(transfer(args)).rejects.toThrow();
    session.state = 'completed';
    await transfer(args);
    expect(job.state).toBe('Ready');
    expect(api.put).toHaveBeenCalledTimes(1);
    expect(api.complete).toHaveBeenCalledTimes(1);
    expect(api.put.mock.calls[0][1].part_number).toBe(2);
  });
  it.each(['encrypted or disabled','changed file','corrupt part','expired','quota'])('fails closed for %s', async reason => {
    const {api,args,job,session} = fixture();
    if (reason === 'encrypted or disabled') api.capability = async () => ({ready:false});
    if (reason === 'changed file') job.digest = 'bad';
    if (reason === 'corrupt part') session.parts[0].sha256_hex = 'bad';
    if (reason === 'expired') session.state = 'expired';
    if (reason === 'quota') job.size = 6 * 1024 ** 3;
    await expect(transfer(args)).rejects.toThrow();
    expect(api.put).not.toHaveBeenCalled();
    expect(api.complete).not.toHaveBeenCalled();
  });
  it('renews expired grants with no auth forwarding and refuses revoked access', async () => {
    const ctx = { pg:true,workspaceId:'w',assertCurrent(){} };
    const grant = {url:'https://provider.invalid/object',headers:{'x-amz-checksum-sha256':btoa('\0'.repeat(32)),Authorization:'discard'}};
    const request = vi.fn(async () => Response.json(grant));
    const signal = new AbortController().signal;
    const api = storageClient(ctx,{channel:'c'},signal,request);
    const put = vi.fn().mockResolvedValueOnce(new Response(null,{status:403})).mockResolvedValueOnce(new Response());
    vi.stubGlobal('fetch',put);
    await api.put('o',{sha256_hex:digest},new Blob(),signal);
    expect(request).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[0][1]).toMatchObject({ credentials:'omit',redirect:'error',mode:'cors' });
    expect(Object.keys(put.mock.calls[0][1].headers)).toEqual(['x-amz-checksum-sha256']);
    request.mockResolvedValueOnce(new Response(null,{status:403}));
    await expect(api.status('o')).rejects.toThrow(/denied/);
  });
  it('requires a partial response to seek and forwards Range to the signed route', async () => {
    const request = vi.fn(async () => new Response('audio',{status:206}));
    const api = storageClient({pg:true,workspaceId:'w'},{channel:'c'},new AbortController().signal,request);
    expect((await api.read('o','bytes=12-')).status).toBe(206);
    expect(request.mock.calls[0][2].range).toBe('bytes=12-');
    request.mockResolvedValueOnce(new Response('full'));
    await expect(api.read('o','bytes=12-')).rejects.toThrow();
  });
});

it('routes an entire Core transfer to the existing resource row and streams its bytes', async () => {
  const ctx = { workspaceId:'w', options:{appNpub:'app'}, assertCurrent(){} };
  const job = { table:'items',key:'r',id:'m',size:1,name:'episode',type:'audio/mpeg' };
  const session = { object_id:'o',state:'uploading',part_bytes:PART,size_bytes:1,sha256_hex:digest,parts:[] };
  const request = vi.fn(async (path, ctx, {body}) => {
    if (path.endsWith('capabilities')) return Response.json({features:[
      {id:'app-resource-multipart.v1',version:1,ready:true,part_bytes:PART,max_bytes:PART*2},
    ]});
    expect(path.startsWith('/api/v5/workspaces/w/apps/app/tables/items/rows/r/objects/')).toBe(true);
    if (path.endsWith('/parts')) return Response.json({url:'https://provider.invalid/upload',
      headers:{'x-amz-checksum-sha256':btoa('\0'.repeat(32))}});
    if (path.endsWith('/complete')) return Response.json({...session,state:'completed'});
    if (path.endsWith('/objects/o')) return new Response('x');
    if (path.endsWith('/multipart')) expect(body.client_mutation_id).toBe(job.id);
    return Response.json(session);
  });
  const signal = new AbortController().signal;
  const api = storageClient(ctx,job,signal,request);
  vi.stubGlobal('fetch',vi.fn(async () => new Response()));
  try {
    await transfer({job, signal, api, file:{name:job.name,size:1,slice:()=>new Blob(['x'])},
      hash:async()=>({digest,parts:[digest]}),save:async patch=>Object.assign(job,patch)});
    expect(job.state).toBe('Ready');
    const result = await api.read(job.object);
    expect(await result.text()).toBe('x');
  } finally { vi.unstubAllGlobals(); }
});

it('uses the typed voice note media route for a seek', async () => {
  const request = vi.fn(async () => new Response('audio',{status:206}));
  const api = storageClient({pg:true,workspaceId:'w'},{channel:'c',audioNoteId:'n'},new AbortController().signal,request);
  await api.read('o','bytes=1024-');
  expect(request.mock.calls[0][0]).toBe('/api/v4/flightdeck-pg/workspaces/w/audio-notes/n/media');
  expect(request.mock.calls[0][2].range).toBe('bytes=1024-');
});
