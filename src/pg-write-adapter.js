import { readPublicationHold } from './docs/publication-holds.js';
import { getCurrentWorkspaceDbKey, getWorkspaceDb } from './db.js';
import { requestTowerPgContext } from './api.js';
import {
  createTowerPgChannelAudioNote,
  createTowerPgChannelDoc,
  createTowerPgChannelFile,
  createTowerPgChannelFileFolder,
  createTowerPgChannelMessage,
  createTowerPgThreadBranch,
  createTowerPgChannelTask,
  archiveTowerPgThread,
  createTowerPgDocComment,
  createTowerPgTaskComment,
  deleteTowerPgDocComment,
  deleteTowerPgDoc,
  deleteTowerPgMessage,
  deleteTowerPgTask,
  deleteTowerPgThread,
  getTowerPgChannelDocs,
  getTowerPgE1Receipt,
  getTowerPgMessage,
  getTowerPgThread,
  moveTowerPgDoc,
  moveTowerPgTask,
  submitTowerPgE1Instruction,
  updateTowerPgDoc,
  updateTowerPgDocComment,
  updateTowerPgFile,
  updateTowerPgMessage,
  updateTowerPgTask,
  updateTowerPgTaskState,
  updateTowerPgThread,
} from './api.js';
import {
  mapPgAudioNoteToLocal,
  mapPgDocToLocal,
  mapPgFileFolderToLocal,
  mapPgFileToLocalDocument,
  mapPgMessageToLocal,
  mapPgDocCommentToLocal,
  mapPgTaskToLocal,
  mapPgTaskCommentToLocal,
  mapPgThreadToLocal,
  resolveTowerPgWorkspaceContext,
  taskMetadataFields,
} from './pg-read-hydrator.js';
import { recordFamilyHash } from './translators/chat.js';
import {
  getPgChannelScopeId,
  resolvePgRecordContext,
} from './pg-record-context.js';
import { addPgEditLeaseToSaveBody } from './pg-edit-session.js';
import { buildAgentInstructionSignature } from './message-instruction-signatures.js';
import { mergeChatStorageAttachments } from './chat-attachments.js';
import { canonicalTaskAgentMentions } from './task-agent-mentions.js';
import { canonicalDocumentAgentMentions } from './document-agent-mentions.js';
import { canonicalActorMentions } from './mention-composer.js';
import { canonicalAgentMentionsFromSelection } from './agent-direct-chat.js';
import { createDiagnosticOperation, finishDiagnosticOperation, emitDiagnostic } from './diagnostics-events.js';
import { getE1Signer, refreshE1WriteAuthority, resolveE1WriteMode } from './e1/runtime.js';
import { E1Refusal } from './e1/errors.js';
import { createTowerE1Transport } from './e1/transport.js';
import { instructionStateFor } from './e1/content.js';
import { parseInstructionEvent, verifyWriteManifestEvent } from './e1/sdk.js';
import {
  attachWithheldInstruction,
  readWithheldInstruction,
  recordWithheldInstruction,
  withheldInstructionState,
} from './e1/withheld-instructions.js';
import {
  assertE1DeferredInstructionRow,
  buildE1DeferredInstruction,
  buildE1InstructionResend,
  buildE1MessageCommand,
  createE1Task,
  e1MessageRequestBody,
  ensureE1MessageInstruction,
  overlayAcceptedPlaintext,
  refuseUnsupportedE1Operation,
  updateE1Task,
  validateE1MessageCommand,
  writeE1Document,
} from './e1/pg-writes.js';

function trimText(value) {
  return String(value ?? '').trim();
}

// Comments share chat's actor types. Task/document body helpers intentionally
// use the older agent-only contract and must not relabel a person comment tag.
function canonicalCommentMentions(body) {
  return canonicalAgentMentionsFromSelection(body, canonicalActorMentions(body));
}

function isMissingPgMessageDeleteError(error) {
  if (!error || error.status !== 404) return false;
  const responseText = String(error.responseText || error.message || '');
  return error.code === 'message_not_found'
    || responseText.includes('"code":"message_not_found"')
    || responseText.includes('Flight Deck PG message not found');
}

function isStalePgRowVersionError(error) {
  if (error?.code === 'stale_row_version') return true;
  const responseText = String(error?.responseText || '').trim();
  if (!responseText) return false;
  try {
    return JSON.parse(responseText)?.code === 'stale_row_version';
  } catch {
    return false;
  }
}

export function resolveTowerPgTaskChannel(store, task = {}) {
  const explicitChannelId = trimText(task.pg_channel_id || task.channel_id);
  const channels = Array.isArray(store?.channels) ? store.channels : [];
  const scopeId = trimText(task.scope_id || task.scope_l1_id);
  const matchesScope = (channel) => {
    if (!channel?.record_id || channel.record_state === 'deleted') return false;
    const channelScopeId = getPgChannelScopeId(channel);
    return !scopeId || channelScopeId === scopeId;
  };
  if (explicitChannelId) {
    const channel = channels.find((entry) => entry?.record_id === explicitChannelId) || null;
    return matchesScope(channel) ? channel : null;
  }
  const selectedId = trimText(store?.selectedChannelId);
  const selected = channels.find((channel) => channel?.record_id === selectedId) || null;
  return matchesScope(selected) ? selected : null;
}

function pgRequestOptions(context) {
  return {
    baseUrl: context.baseUrl,
    appNpub: context.appNpub,
  };
}

/** Encrypted workspaces refuse operations without a qualified E1 route, keeping drafts. */
async function refuseInEncryptedWorkspace(context, what) {
  if ((await resolveE1WriteMode(context)).encrypted) refuseUnsupportedE1Operation(what);
}

function isAmbiguousCreateFailure(error) {
  const status = Number(error?.status || 0);
  if (status >= 500) return true;
  if (status > 0) return false;
  const name = String(error?.name || '').toLowerCase();
  const message = String(error?.message || '').toLowerCase();
  return name === 'aborterror'
    || name === 'timeouterror'
    || message.includes('timeout')
    || message.includes('timed out')
    || message.includes('network')
    || message.includes('failed to fetch')
    || message.includes('load failed');
}

async function findAcceptedTowerPgDocByStorage(context, channelId, storageObjectId) {
  const targetStorageObjectId = trimText(storageObjectId);
  if (!targetStorageObjectId) return null;
  const result = await getTowerPgChannelDocs(context.workspaceId, channelId, {
    ...pgRequestOptions(context),
    limit: 500,
  });
  return (Array.isArray(result?.docs) ? result.docs : [])
    .find((doc) => trimText(doc?.storage_object_id) === targetStorageObjectId) || null;
}

function resolveTowerPgChannelForRecord(store, record = {}) {
  const recordContext = resolvePgRecordContext(store, {
    scopeId: record.scope_id || record.scope_l1_id,
    channelId: record.pg_channel_id || record.channel_id,
    threadId: record.pg_thread_id || record.thread_id,
    includeActiveThread: false,
  });
  return {
    recordContext,
    channel: recordContext.channel,
  };
}

function pgMetadataWithThread(metadata = {}, threadId = null) {
  const base = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? { ...metadata } : {};
  if (threadId) base.thread_id = threadId;
  else delete base.thread_id;
  return base;
}

function pgFileMetadata(file = {}, previous = null) {
  const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  // File hydration uses pg_file_metadata, unlike Docs. Retain that snapshot when legacy callers supply
  // metadata edits; an empty/missing edit is not an instruction to erase unknown persisted fields.
  const sameRecord = previous?.record_id === file.record_id
    && (!previous?.pg_workspace_id || !file.pg_workspace_id || previous.pg_workspace_id === file.pg_workspace_id);
  const canonical = object(file.pg_file_metadata) ?? (sameRecord ? object(previous?.pg_file_metadata) : null);
  return { ...canonical, ...object(file.metadata), ...object(file.pg_metadata) };
}

function pgTaskMetadata(task = {}) {
  const base = task.pg_metadata && typeof task.pg_metadata === 'object' && !Array.isArray(task.pg_metadata)
    ? { ...task.pg_metadata }
    : task.metadata && typeof task.metadata === 'object' && !Array.isArray(task.metadata)
      ? { ...task.metadata }
      : {};
  base.board_order = task.board_order ?? null;
  base.parent_task_id = task.parent_task_id || null;
  base.tags = typeof task.tags === 'string' ? task.tags : '';
  base.scheduled_for = task.scheduled_for || null;
  const assignees = normalizeTaskAssigneeNpubs(task);
  if (assignees.length > 1) throw new Error('Tasks accept zero or one assignee');
  base.assigned_to_npub = assignees[0] || null;
  delete base.assigned_to_npubs;
  base.predecessor_task_ids = Array.isArray(task.predecessor_task_ids)
    ? task.predecessor_task_ids
    : null;
  base.flow_id = task.flow_id || null;
  base.flow_run_id = task.flow_run_id || null;
  base.flow_step = task.flow_step || null;
  base.source_links = Array.isArray(task.source_links) ? task.source_links : [];
  base.references = Array.isArray(task.references) ? task.references : [];
  base.deliverable_links = Array.isArray(task.deliverable_links) ? task.deliverable_links : [];
  base.mentions = canonicalTaskAgentMentions(task.description);
  return base;
}

function isMetadataTaskPatch(patch = {}) {
  return [
    'board_order',
    'tags',
    'scheduled_for',
    'predecessor_task_ids',
    'flow_id',
    'flow_run_id',
    'flow_step',
    'source_links',
    'references',
    'deliverable_links',
  ].some((key) => Object.prototype.hasOwnProperty.call(patch, key));
}

function normalizeTaskAssigneeNpubs(task = {}) {
  const raw = Array.isArray(task) ? task
    : Object.prototype.hasOwnProperty.call(task || {}, 'assigned_to_npub') ? [task.assigned_to_npub]
      : Array.isArray(task?.assigned_to_npubs) ? task.assigned_to_npubs
        : typeof task === 'string' ? [task] : [];
  return [...new Set(raw.map(npub => trimText(npub)).filter(Boolean))];
}

function withAssignedNpubs(task = {}, npubs = []) {
  const assigned_to_npubs = [...new Set((Array.isArray(npubs) ? npubs : [])
    .map((npub) => trimText(npub))
    .filter(Boolean))];
  return {
    ...task,
    assigned_to_npubs,
    assigned_to_npub: assigned_to_npubs[0] || null,
  };
}

function pgAudioTargetType(familyHash) {
  const family = trimText(familyHash);
  if (family === recordFamilyHash('chat_message')) return 'message';
  if (family === recordFamilyHash('task')) return 'task';
  if (family === recordFamilyHash('document')) return 'doc';
  return null;
}

export async function createTowerPgTaskFromLocal(store, task) {
  const context = resolveTowerPgWorkspaceContext(store);
  if (!context.workspaceId || !context.workspaceOwnerNpub || !context.baseUrl) throw new Error('Tower PG workspace is not ready');
  const recordContext = resolvePgRecordContext(store, {
    scopeId: task.scope_id || task.scope_l1_id,
    channelId: task.pg_channel_id || task.channel_id,
    threadId: task.pg_thread_id || task.thread_id,
    includeActiveThread: false,
  });
  const channel = resolveTowerPgTaskChannel(store, {
    ...task,
    pg_channel_id: recordContext.channelId,
    scope_id: recordContext.scopeId,
  });
  if (!channel?.record_id) throw new Error('Selected PG channel does not match the task scope');
  const mentions = canonicalTaskAgentMentions(task.description);
  const e1Mode = await resolveE1WriteMode(context);
  if (e1Mode.encrypted) {
    const { result: e1Result, sealed, payload } = await createE1Task({
      context, channel, task, threadId: recordContext.threadId || null,
      metadata: pgTaskMetadata(task), mentions,
      keyring: e1Mode.keyring, signer: await getE1Signer(context), requestOptions: pgRequestOptions(context),
    });
    const mapped = mapPgTaskToLocal(e1Result.task, { workspaceOwnerNpub: context.workspaceOwnerNpub });
    return overlayAcceptedPlaintext(mapped, sealed.mEvent, {
      title: task.title || 'Untitled task',
      description: task.description || '',
      priority: task.priority || 'sand',
      ...taskMetadataFields(payload.metadata),
      pg_metadata: { ...payload.metadata, mentions },
    });
  }
  const result = await createTowerPgChannelTask(context.workspaceId, channel.record_id, {
    title: task.title,
    description: task.description || null,
    state: task.state || 'new',
    priority: task.priority || 'sand',
    thread_id: recordContext.threadId || null,
    metadata: pgTaskMetadata(task),
    mentions,
  }, pgRequestOptions(context));
  const accepted = mapPgTaskToLocal(result.task, { workspaceOwnerNpub: context.workspaceOwnerNpub });
  return accepted;
}

export async function createTowerPgDocFromLocal(store, document) {
  const context = resolveTowerPgWorkspaceContext(store);
  if (!context.workspaceId || !context.workspaceOwnerNpub || !context.baseUrl) throw new Error('Tower PG workspace is not ready');
  const { recordContext, channel } = resolveTowerPgChannelForRecord(store, document);
  if (!channel?.record_id) throw new Error('Selected PG channel does not match the document scope');
  const e1Mode = await resolveE1WriteMode(context);
  if (e1Mode.encrypted) {
    const mentions = canonicalDocumentAgentMentions(document.content);
    const { result, sealed, payload } = await writeE1Document({
      context, channel, document, operation: 'create', mentions,
      metadata: pgMetadataWithThread(document.pg_metadata || document.metadata, recordContext.threadId),
      keyring: e1Mode.keyring, signer: await getE1Signer(context), requestOptions: pgRequestOptions(context),
    });
    return overlayAcceptedPlaintext(mapPgDocToLocal(result.doc, { workspaceOwnerNpub: context.workspaceOwnerNpub }), sealed.mEvent, {
      title: payload.title || 'Untitled document',
      content: document.content || '',
      pg_metadata: { ...payload.metadata, mentions },
    });
  }
  const body = {
    title: document.title || 'Untitled document',
    storage_object_id: document.content_storage_object_id || document.storage_object_id,
    summary: document.content || null,
    metadata: {
      ...pgMetadataWithThread(document.pg_metadata || document.metadata, recordContext.threadId),
      mentions: canonicalDocumentAgentMentions(document.content),
    },
    mentions: canonicalDocumentAgentMentions(document.content),
  };
  // A previous POST may have committed even when its response was lost. The
  // uploaded storage object is unique to this logical create, so reconcile it
  // before retrying and after ambiguous transport/server failures.
  const alreadyAccepted = await findAcceptedTowerPgDocByStorage(
    context,
    channel.record_id,
    body.storage_object_id,
  );
  let result;
  if (alreadyAccepted) {
    result = { doc: alreadyAccepted };
  } else {
    try {
      result = await createTowerPgChannelDoc(
        context.workspaceId,
        channel.record_id,
        body,
        pgRequestOptions(context),
      );
    } catch (error) {
      if (!isAmbiguousCreateFailure(error)) throw error;
      const reconciled = await findAcceptedTowerPgDocByStorage(
        context,
        channel.record_id,
        body.storage_object_id,
      ).catch(() => null);
      if (!reconciled) throw error;
      result = { doc: reconciled };
    }
  }
  return mapPgDocToLocal(result.doc, { workspaceOwnerNpub: context.workspaceOwnerNpub });
}

export async function updateTowerPgDocFromLocal(store, document, previousDocument = null) {
  const context = resolveTowerPgWorkspaceContext(store);
  if (!context.workspaceId || !document?.record_id) throw new Error('Tower PG doc is not ready');
  const e1Mode = await resolveE1WriteMode(context);
  if (e1Mode.encrypted) {
    const { channel } = resolveTowerPgChannelForRecord(store, previousDocument || document);
    if (!channel?.record_id) throw new Error('Selected PG channel does not match the document scope');
    const mentions = canonicalDocumentAgentMentions(document.content);
    const saveFields = {
      row_version: document.pg_save_base_row_version ?? previousDocument?.version ?? document.version ?? undefined,
      ...(document.pg_save_base_available !== undefined ? { base_available: document.pg_save_base_available !== false } : {}),
      ...(document.pg_save_base_version_id ? { base_version_id: document.pg_save_base_version_id } : {}),
      // The canonical body is the stored container, so its hash is the verified content digest.
      ...((previousDocument || document).e1_revision?.content_digest ? { base_body_sha256_hex: (previousDocument || document).e1_revision.content_digest } : {}),
    };
    const leased = document.pg_save_requires_lease === false
      ? saveFields
      : addPgEditLeaseToSaveBody(store, previousDocument || document, 'document', saveFields);
    const hold = await readPublicationHold(getWorkspaceDb(), context.workspaceId, document.record_id);
    if (hold && document.pg_publication_hold_generation !== hold.generation) throw new Error('Detached document draft requires reviewed explicit Save.');
    const { result, sealed, payload } = await writeE1Document({
      context, channel, document, previousDocument, operation: 'update', mentions, saveFields: leased,
      metadata: pgMetadataWithThread(document.pg_metadata || document.metadata, document.pg_thread_id || document.thread_id),
      keyring: e1Mode.keyring, signer: await getE1Signer(context), requestOptions: pgRequestOptions(context),
    });
    const accepted = overlayAcceptedPlaintext(mapPgDocToLocal({ ...result.doc, canonical_version: result.canonical_version || null }, { workspaceOwnerNpub: context.workspaceOwnerNpub }), sealed.mEvent, {
      title: payload.title || 'Untitled document',
      content: document.content || '',
      pg_metadata: { ...payload.metadata, mentions },
    });
    return store.acceptSelectedPgDocSaveCanonical?.(accepted, document) || accepted;
  }
  const bodySave = Boolean(document.content_storage_object_id || document.storage_object_id);
  const saveBody = {
    row_version: document.pg_save_base_row_version ?? previousDocument?.version ?? document.version ?? undefined,
    ...(bodySave ? { base_available: document.pg_save_base_available !== false } : {}),
    ...(bodySave && document.pg_save_base_version_id ? { base_version_id: document.pg_save_base_version_id } : {}),
    ...(bodySave && document.pg_save_base_body_sha256_hex ? { base_body_sha256_hex: document.pg_save_base_body_sha256_hex } : {}),
    title: document.title || 'Untitled document',
    ...(!bodySave ? { channel_id: document.pg_channel_id || document.channel_id || undefined } : {}),
    storage_object_id: document.content_storage_object_id || document.storage_object_id,
    summary: document.content || null,
    metadata: {
      ...pgMetadataWithThread(document.pg_metadata || document.metadata, document.pg_thread_id || document.thread_id),
      mentions: canonicalDocumentAgentMentions(document.content),
    },
    mentions: canonicalDocumentAgentMentions(document.content),
  };
  const body = document.pg_save_requires_lease === false
    ? saveBody
    : addPgEditLeaseToSaveBody(store, previousDocument || document, 'document', saveBody);
  const hold = await readPublicationHold(getWorkspaceDb(), context.workspaceId, document.record_id);
  if (hold && document.pg_publication_hold_generation !== hold.generation) throw new Error('Detached document draft requires reviewed explicit Save.');
  const result = await updateTowerPgDoc(context.workspaceId, document.record_id, body, pgRequestOptions(context));
  const accepted = mapPgDocToLocal({
    ...result.doc,
    canonical_version: result.canonical_version || null,
  }, { workspaceOwnerNpub: context.workspaceOwnerNpub });
  return store.acceptSelectedPgDocSaveCanonical?.(accepted, document) || accepted;
}

export async function deleteTowerPgDocFromLocal(store, document) {
  const context = resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Deleting encrypted documents');
  if (!context.workspaceId || !document?.record_id) throw new Error('Tower PG doc is not ready');
  const result = await deleteTowerPgDoc(context.workspaceId, document.record_id, {
    rowVersion: document.version || undefined,
    ...pgRequestOptions(context),
  });
  return mapPgDocToLocal(result.doc, { workspaceOwnerNpub: context.workspaceOwnerNpub });
}

export async function moveTowerPgDocFromLocal(store, document, destinationChannelId, destinationScopeId = null) {
  const context = resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Moving encrypted documents');
  if (!context.workspaceId || !document?.record_id) throw new Error('Tower PG doc is not ready');
  const result = await moveTowerPgDoc(context.workspaceId, document.record_id, {
    destination_channel_id: trimText(destinationChannelId),
    ...(trimText(destinationScopeId) ? { destination_scope_id: trimText(destinationScopeId) } : {}),
    ...(document.version ? { row_version: document.version } : {}),
  }, pgRequestOptions(context));
  const mapped = mapPgDocToLocal(result.doc, { workspaceOwnerNpub: context.workspaceOwnerNpub });
  return {
    ...document,
    ...mapped,
    content: document.content ?? mapped.content,
  };
}

export async function createTowerPgFileFromLocal(store, file) {
  const context = resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Files');
  if (!context.workspaceId || !context.workspaceOwnerNpub || !context.baseUrl) throw new Error('Tower PG workspace is not ready');
  const { recordContext, channel } = resolveTowerPgChannelForRecord(store, file);
  if (!channel?.record_id) throw new Error('Selected PG channel does not match the file scope');
  const result = await createTowerPgChannelFile(context.workspaceId, channel.record_id, {
    storage_object_id: file.storage_object_id || file.content_storage_object_id,
    folder_id: file.folder_id || file.pg_folder_id || null,
    display_name: file.display_name || file.title || null,
    description: file.description || file.content || null,
    metadata: pgMetadataWithThread(pgFileMetadata(file), recordContext.threadId),
  }, pgRequestOptions(context));
  return mapPgFileToLocalDocument(result.file, { workspaceOwnerNpub: context.workspaceOwnerNpub });
}

export async function updateTowerPgFileFromLocal(store, file, previous = null) {
  const context = resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Files');
  if (!context.workspaceId || !context.workspaceOwnerNpub || !context.baseUrl || !file?.record_id) throw new Error('Tower PG file is not ready');
  const { recordContext, channel } = resolveTowerPgChannelForRecord(store, file);
  if (!channel?.record_id) throw new Error('Selected PG channel does not match the file scope');
  const snapshot = pgFileMetadata(file, previous);
  const metadata = pgMetadataWithThread(snapshot, recordContext.threadId);
  const result = await updateTowerPgFile(context.workspaceId, file.record_id, {
    row_version: previous?.version || file.version || undefined,
    channel_id: channel.record_id,
    folder_id: file.folder_id ?? file.pg_folder_id ?? null,
    display_name: file.display_name || file.title || null,
    description: file.description || file.content || null,
    ...(Object.keys(metadata).length || Object.hasOwn(snapshot, 'thread_id') ? { metadata } : {}),
  }, pgRequestOptions(context));
  return mapPgFileToLocalDocument(result.file, { workspaceOwnerNpub: context.workspaceOwnerNpub });
}

export async function createTowerPgFileFolderFromLocal(store, folder) {
  const context = resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Folders');
  if (!context.workspaceId || !context.workspaceOwnerNpub || !context.baseUrl) throw new Error('Tower PG workspace is not ready');
  const { recordContext, channel } = resolveTowerPgChannelForRecord(store, {
    scope_id: folder.scope_id,
    pg_channel_id: folder.channel_id,
  });
  if (!channel?.record_id) throw new Error('Selected PG channel does not match the folder scope');
  const result = await createTowerPgChannelFileFolder(context.workspaceId, channel.record_id, {
    title: folder.title,
    parent_folder_id: folder.parent_folder_id || null,
    metadata: pgMetadataWithThread(folder.metadata, recordContext.threadId),
  }, pgRequestOptions(context));
  return mapPgFileFolderToLocal(result.folder);
}

export async function createTowerPgAudioNoteFromLocal(store, audioNote) {
  const context = resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Audio notes');
  if (!context.workspaceId || !context.workspaceOwnerNpub || !context.baseUrl) throw new Error('Tower PG workspace is not ready');
  const { recordContext, channel } = resolveTowerPgChannelForRecord(store, audioNote);
  if (!channel?.record_id) throw new Error('Selected PG channel does not match the audio note scope');
  const targetType = pgAudioTargetType(audioNote.target_record_family_hash);
  const targetId = trimText(audioNote.target_record_id);
  const title = trimText(audioNote.title);
  const transcriptPreview = typeof audioNote.transcript_preview === 'string' ? audioNote.transcript_preview : '';
  const summary = typeof audioNote.summary === 'string' ? audioNote.summary : '';
  const durationSeconds = Number(audioNote.duration_seconds);
  const audioBody = {
    storage_object_id: audioNote.storage_object_id,
    mime_type: audioNote.mime_type || 'audio/webm;codecs=opus',
    ...(title ? { title } : {}),
    ...(recordContext.threadId ? { thread_id: recordContext.threadId } : {}),
    ...(targetType && targetId ? { target_type: targetType, target_id: targetId } : {}),
    ...(Number.isFinite(durationSeconds) ? { duration_seconds: durationSeconds } : {}),
    size_bytes: audioNote.size_bytes ?? 0,
    media_encryption: audioNote.media_encryption || {},
    waveform_preview: audioNote.waveform_preview || [],
    transcript_status: audioNote.transcript_status || 'not_requested',
    ...(transcriptPreview ? { transcript_preview: transcriptPreview } : {}),
    ...(summary ? { summary } : {}),
    record_state: audioNote.record_state || 'active',
    metadata: audioNote.pg_metadata || audioNote.metadata || {},
  };
  const result = await createTowerPgChannelAudioNote(context.workspaceId, channel.record_id, audioBody, pgRequestOptions(context));
  return mapPgAudioNoteToLocal(result.audio_note, {
    workspaceOwnerNpub: context.workspaceOwnerNpub,
    senderNpub: store?.session?.npub,
  });
}

export async function updateTowerPgTaskFromLocal(store, task, previousTask = null, patch = {}) {
  const context = resolveTowerPgWorkspaceContext(store);
  if (!context.workspaceId || !task?.record_id) throw new Error('Tower PG task is not ready');
  const body = {
    row_version: previousTask?.version || task.version || undefined,
  };
  const patchKeys = Object.keys(patch || {});
  const assignmentPatch = Object.prototype.hasOwnProperty.call(patch, 'assigned_to_npubs')
    || Object.prototype.hasOwnProperty.call(patch, 'assigned_to_npub');
  const nonAssignmentPatchKeys = patchKeys.filter((key) => key !== 'assigned_to_npubs' && key !== 'assigned_to_npub');
  const onlyState = nonAssignmentPatchKeys.length === 1 && Object.prototype.hasOwnProperty.call(patch, 'state');
  let acceptedTask = null;
  const e1Mode = await resolveE1WriteMode(context);
  if (e1Mode.encrypted && assignmentPatch) refuseUnsupportedE1Operation('Assigning encrypted tasks');
  if (e1Mode.encrypted && nonAssignmentPatchKeys.length) {
    // Encrypted workspaces have no clear state route: state travels as the structural
    // field of one full re-encrypted revision (title, description, priority, metadata).
    const rowVersion = body.row_version;
    const state = Object.prototype.hasOwnProperty.call(patch, 'state') ? task.state : undefined;
    const mentions = canonicalTaskAgentMentions(task.description);
    const { result, sealed, payload } = await updateE1Task({
      store, context, task, previousTask, metadata: pgTaskMetadata(task), mentions, rowVersion, state,
      keyring: e1Mode.keyring, signer: await getE1Signer(context), requestOptions: pgRequestOptions(context),
    });
    const mapped = mapPgTaskToLocal(result.task, { workspaceOwnerNpub: context.workspaceOwnerNpub });
    return overlayAcceptedPlaintext(mapped, sealed.mEvent, {
      title: task.title || 'Untitled task',
      description: task.description || '',
      priority: task.priority || 'sand',
      ...taskMetadataFields(payload.metadata),
      pg_metadata: { ...payload.metadata, mentions },
    });
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'state')) {
    const result = await updateTowerPgTaskState(context.workspaceId, task.record_id, {
      ...body,
      state: task.state,
    }, pgRequestOptions(context));
    acceptedTask = mapPgTaskToLocal(result.task, { workspaceOwnerNpub: context.workspaceOwnerNpub });
    if (onlyState && !assignmentPatch) {
      return acceptedTask;
    }
  }
  const patchBody = {
    row_version: acceptedTask?.version || body.row_version,
  };
  if (Object.prototype.hasOwnProperty.call(patch, 'title')) patchBody.title = task.title;
  if (Object.prototype.hasOwnProperty.call(patch, 'description')) {
    patchBody.description = task.description || null;
    patchBody.mentions = canonicalTaskAgentMentions(task.description);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'priority')) patchBody.priority = task.priority || 'sand';
  if (assignmentPatch || isMetadataTaskPatch(patch)) patchBody.metadata = pgTaskMetadata(task);
  if (Object.keys(patchBody).length > 1) {
    const result = await updateTowerPgTask(
      context.workspaceId,
      task.record_id,
      patchBody,
      pgRequestOptions(context),
    );
    acceptedTask = mapPgTaskToLocal(result.task, { workspaceOwnerNpub: context.workspaceOwnerNpub });
  } else if (!acceptedTask) {
    acceptedTask = previousTask || task;
  }

  return acceptedTask;
}

export async function syncTowerPgTaskAssignments(store, taskId, previousNpubs = [], nextNpubs = [], contextOverride = null) {
  const context = contextOverride || resolveTowerPgWorkspaceContext(store);
  if (!context.workspaceId || !taskId) throw new Error('Tower PG task assignments are not ready');
  // Assignee routing stays private until the server's E1 clear-field allowlist includes it.
  await refuseInEncryptedWorkspace(context, 'Assigning encrypted tasks');
  const next = normalizeTaskAssigneeNpubs(nextNpubs);
  if (next.length > 1) throw new Error('Tasks accept zero or one assignee');
  const result = await updateTowerPgTask(context.workspaceId, taskId,
    { assigned_to_npub: next[0] || null }, pgRequestOptions(context));
  return mapPgTaskToLocal(result.task, { workspaceOwnerNpub: context.workspaceOwnerNpub });
}

export async function deleteTowerPgTaskFromLocal(store, task) {
  const context = resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Deleting encrypted tasks');
  if (!context.workspaceId || !task?.record_id) throw new Error('Tower PG task is not ready');
  const result = await deleteTowerPgTask(context.workspaceId, task.record_id, {
    rowVersion: task.version || undefined,
    ...pgRequestOptions(context),
  });
  return mapPgTaskToLocal(result.task, { workspaceOwnerNpub: context.workspaceOwnerNpub });
}

export async function moveTowerPgTaskFromLocal(store, task, destinationChannelId, destinationScopeId = null) {
  const context = resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Moving encrypted tasks');
  if (!context.workspaceId || !task?.record_id) throw new Error('Tower PG task is not ready');
  const result = await moveTowerPgTask(context.workspaceId, task.record_id, {
    destination_channel_id: trimText(destinationChannelId),
    ...(trimText(destinationScopeId) ? { destination_scope_id: trimText(destinationScopeId) } : {}),
    ...(task.version ? { row_version: task.version } : {}),
  }, pgRequestOptions(context));
  return withAssignedNpubs(
    mapPgTaskToLocal(result.task, { workspaceOwnerNpub: context.workspaceOwnerNpub }),
    normalizeTaskAssigneeNpubs(result.task),
  );
}

export async function createTowerPgTaskCommentFromLocal(store, comment, contextOverride = null) {
  const context = contextOverride || resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Comments');
  if (!context.workspaceId || !comment?.target_record_id) throw new Error('Tower PG task comments are not ready');
  const metadata = comment.pg_metadata && typeof comment.pg_metadata === 'object' && !Array.isArray(comment.pg_metadata)
    ? { ...comment.pg_metadata }
    : {};
  const clientRecordId = trimText(comment.pg_client_record_id || comment.record_id);
  if (clientRecordId) metadata.client_record_id = clientRecordId;
  const mentions = canonicalCommentMentions(comment.body);
  metadata.mentions = mentions;
  const result = await createTowerPgTaskComment(context.workspaceId, comment.target_record_id, {
    body: comment.body,
    ...(comment.pg_thread_id ? { thread_id: comment.pg_thread_id } : {}),
    mentions,
    metadata,
  }, pgRequestOptions(context));
  return mapPgTaskCommentToLocal(result.comment, {
    workspaceOwnerNpub: context.workspaceOwnerNpub,
    senderNpub: context.sessionNpub || store?.session?.npub,
  });
}

export async function createTowerPgDocCommentFromLocal(store, comment) {
  const context = resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Comments');
  if (!context.workspaceId || !comment?.target_record_id) throw new Error('Tower PG document comments are not ready');
  const metadata = comment.pg_metadata && typeof comment.pg_metadata === 'object' && !Array.isArray(comment.pg_metadata)
    ? { ...comment.pg_metadata }
    : {};
  if (comment.anchor_block_id) metadata.anchor_block_id = comment.anchor_block_id;
  if (comment.anchor_line_number != null && Number.isFinite(Number(comment.anchor_line_number))) metadata.anchor_line_number = Number(comment.anchor_line_number);
  if (comment.anchor_end_line_number != null && Number.isFinite(Number(comment.anchor_end_line_number))) metadata.anchor_end_line_number = Number(comment.anchor_end_line_number);
  if (typeof comment.anchor_quote === 'string' && comment.anchor_quote) metadata.anchor_quote = comment.anchor_quote;
  if (comment.anchor_start_offset != null && Number.isFinite(Number(comment.anchor_start_offset))) metadata.anchor_start_offset = Number(comment.anchor_start_offset);
  if (comment.anchor_end_offset != null && Number.isFinite(Number(comment.anchor_end_offset))) metadata.anchor_end_offset = Number(comment.anchor_end_offset);
  metadata.comment_status = comment.comment_status || metadata.comment_status || 'open';
  const mentions = canonicalCommentMentions(comment.body);
  metadata.mentions = mentions;
  const body = {
    body: comment.body,
    ...(comment.parent_comment_id ? { parent_comment_id: comment.parent_comment_id } : {}),
    mentions,
    metadata,
  };
  const result = await createTowerPgDocComment(context.workspaceId, comment.target_record_id, body, pgRequestOptions(context));
  return mapPgDocCommentToLocal(result.comment, {
    workspaceOwnerNpub: context.workspaceOwnerNpub,
    senderNpub: store?.session?.npub,
  });
}

export async function updateTowerPgDocCommentFromLocal(store, comment) {
  const context = resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Comments');
  if (!context.workspaceId || !comment?.target_record_id || !comment?.record_id) throw new Error('Tower PG document comments are not ready');
  const metadata = comment.pg_metadata && typeof comment.pg_metadata === 'object' && !Array.isArray(comment.pg_metadata)
    ? { ...comment.pg_metadata }
    : {};
  if (comment.anchor_block_id) metadata.anchor_block_id = comment.anchor_block_id;
  if (comment.anchor_line_number != null && Number.isFinite(Number(comment.anchor_line_number))) metadata.anchor_line_number = Number(comment.anchor_line_number);
  if (comment.anchor_end_line_number != null && Number.isFinite(Number(comment.anchor_end_line_number))) metadata.anchor_end_line_number = Number(comment.anchor_end_line_number);
  if (typeof comment.anchor_quote === 'string' && comment.anchor_quote) metadata.anchor_quote = comment.anchor_quote;
  if (comment.anchor_start_offset != null && Number.isFinite(Number(comment.anchor_start_offset))) metadata.anchor_start_offset = Number(comment.anchor_start_offset);
  if (comment.anchor_end_offset != null && Number.isFinite(Number(comment.anchor_end_offset))) metadata.anchor_end_offset = Number(comment.anchor_end_offset);
  metadata.comment_status = comment.comment_status || metadata.comment_status || 'open';
  const result = await updateTowerPgDocComment(context.workspaceId, comment.target_record_id, comment.record_id, {
    comment_status: metadata.comment_status,
    row_version: comment.previous_version || comment.version || undefined,
  }, pgRequestOptions(context));
  return mapPgDocCommentToLocal(result.comment, {
    workspaceOwnerNpub: context.workspaceOwnerNpub,
    senderNpub: store?.session?.npub,
  });
}

export async function deleteTowerPgDocCommentFromLocal(store, comment) {
  const context = resolveTowerPgWorkspaceContext(store);
  if (!context.workspaceId || !comment?.target_record_id || !comment?.record_id) throw new Error('Tower PG document comments are not ready');
  const result = await deleteTowerPgDocComment(context.workspaceId, comment.target_record_id, comment.record_id, {
    rowVersion: comment.version || undefined,
    ...pgRequestOptions(context),
  });
  return {
    ...mapPgDocCommentToLocal(result.comment, {
      workspaceOwnerNpub: context.workspaceOwnerNpub,
      senderNpub: store?.session?.npub,
    }),
    record_state: 'deleted',
  };
}

export async function createTowerPgMessageFromLocal(store, message, options = {}) {
  message = { ...message };
  const sourceDbKey = getCurrentWorkspaceDbKey();
  const commandDb = message.pg_backend && trimText(message.pg_client_request_id) ? getWorkspaceDb() : null;
  const context = resolveTowerPgWorkspaceContext(store);
  if (!context.workspaceId || !message?.channel_id) throw new Error('Tower PG chat is not ready');
  const assertSource = () => {
    const current = resolveTowerPgWorkspaceContext(store);
    if (getCurrentWorkspaceDbKey() !== sourceDbKey
      || (commandDb && getWorkspaceDb() !== commandDb)
      || (message.pg_workspace_id && message.pg_workspace_id !== context.workspaceId)
      || ['workspaceId', 'baseUrl', 'appNpub', 'sessionNpub', 'generation'].some(key => current[key] !== context[key])) {
      throw new Error('Workspace changed before message could be sent. Retry in its original workspace.');
    }
  };
  assertSource();
  const parentMessage = options.parentMessage || null;
  const threadId = trimText(options.threadId || parentMessage?.pg_thread_id || message?.pg_thread_id || message?.thread_id);
  if (trimText(message?.parent_message_id) && !threadId) {
    throw new Error('Tower PG reply thread id is missing');
  }
  const messageBody = message.body;
  const metadata = message?.pg_metadata && typeof message.pg_metadata === 'object' && !Array.isArray(message.pg_metadata)
    ? JSON.parse(JSON.stringify(message.pg_metadata))
    : {};
  const attachments = JSON.parse(JSON.stringify(mergeChatStorageAttachments(messageBody, message?.attachments)));
  if (attachments.length > 0) {
    metadata.attachments = attachments;
  }
  const clientRecordId = trimText(message?.pg_client_record_id || message?.record_id);
  if (clientRecordId) metadata.client_record_id = clientRecordId;
  const clientRequestId = trimText(message?.pg_client_request_id);
  const threadTitle = trimText(message?.pg_thread_title);
  // Ordinary chat rows are the durable outbox. Freeze JSON (including the
  // instruction signature) before POST; fresh NIP-98 headers still sign each
  // delivery. Never rebuild metadata under an existing idempotency key.
  const identity = {
    workspaceId: context.workspaceId, channelId: message.channel_id,
    baseUrl: context.baseUrl, appNpub: context.appNpub, sessionNpub: context.sessionNpub,
  };
  const validateCommand = command => {
    if (command?.version !== 1 || typeof command.json !== 'string'
      || Object.keys(identity).some(key => command[key] !== identity[key])) {
      throw new Error('Saved message command does not match this account or destination. Retry in its original workspace.');
    }
    const payload = JSON.parse(command.json);
    if ((payload.client_request_id || '') !== clientRequestId || payload.body !== messageBody
      || (payload.thread_id || '') !== threadId
      || (!threadId && payload.create_thread !== true)
      || (threadId && payload.create_thread)
      || (clientRecordId && payload.metadata?.client_record_id !== clientRecordId)
      || !payload.message_signature || typeof payload.message_signature !== 'object') {
      throw new Error('Saved message command differs from its original message. Recovery is required.');
    }
    return payload;
  };
  const assertPendingRow = row => {
    const fields = ['record_id', 'channel_id', 'body', 'sender_npub', 'pg_client_request_id',
      'pg_workspace_id', 'parent_message_id', 'pg_thread_id', 'thread_id', 'pg_client_record_id'];
    if (!row || row.pg_backend !== true || row.pg_record_type || row.record_state === 'deleted'
      || fields.some(key => (row[key] ?? null) !== (message[key] ?? null))) {
      throw new Error('Pending message changed before delivery. Refresh before retrying.');
    }
  };
  const e1Mode = await resolveE1WriteMode(context);
  assertSource();
  const validateFrozen = async (frozen) => (frozen?.e1
    ? validateE1MessageCommand(frozen, { message, identity, threadId, clientRequestId, threadTitle })
    : validateCommand(frozen));
  if (e1Mode.encrypted && message.pg_create_command && !message.pg_create_command.e1) {
    throw new Error('Saved message command is not encrypted for this workspace. Recovery is required.');
  }
  let command = message.pg_create_command;
  if (commandDb) {
    if (message.sender_npub !== context.sessionNpub) throw new Error('Pending message belongs to another account.');
    const row = await commandDb.chat_messages.get(message.record_id);
    assertSource();
    assertPendingRow(row);
    command = row.pg_create_command || command;
  }
  if (!command && e1Mode.encrypted) {
    command = await buildE1MessageCommand({
      store, message, identity, threadId, threadTitle, clientRequestId,
      keyring: e1Mode.keyring, signer: await getE1Signer(context),
    });
    assertSource();
  }
  if (!command) {
    const messageSignature = await buildAgentInstructionSignature({
      body: messageBody, workspaceId: context.workspaceId,
      channelId: message.channel_id, threadId,
    });
    assertSource();
    command = { version: 1, ...identity, json: JSON.stringify({
      body: messageBody,
      message_signature: messageSignature,
      ...(Object.keys(metadata).length ? { metadata } : {}),
      ...(clientRequestId ? { client_request_id: clientRequestId } : {}),
      ...(threadId ? { thread_id: threadId } : {
        create_thread: true,
        ...(threadTitle ? { thread_title: threadTitle } : {}),
      }),
    }) };
  }
  if (e1Mode.encrypted !== Boolean(command.e1)) {
    throw new Error('Saved message command does not match this workspace encryption mode. Recovery is required.');
  }
  await validateFrozen(command);
  if (commandDb) {
    const candidate = command;
    const frozen = await commandDb.transaction('rw', commandDb.chat_messages, commandDb.sync_state, async () => {
      assertSource();
      const row = await commandDb.chat_messages.get(message.record_id);
      assertPendingRow(row);
      assertSource();
      // Concurrent preparations of the same command must adopt one winner.
      const winner = row.pg_create_command || candidate;
      if (!winner.e1) validateCommand(winner);
      await commandDb.chat_messages.update(message.record_id, { pg_create_command: winner });
      // A held-back instruction is recorded with its command, so any acceptance path
      // (direct, reconciled or synced) shows it and only Ask again can send one.
      await recordWithheldInstruction(commandDb, { workspaceId: context.workspaceId, command: winner });
      return winner;
    });
    if (frozen.e1) await validateFrozen(frozen);
    command = frozen;
  }
  let payload = await validateFrozen(command);
  // Signing/persistence may wait. Recheck consent and account before delivery.
  await options.assertCanSend?.();
  assertSource();
  if (command.e1) {
    // Deferred I: signed once at first transmission and persisted with the frozen
    // command, so every retry resends identical (B, M, I) bytes.
    command = await ensureE1MessageInstruction(command, {
      signer: await getE1Signer(context),
      persist: (next) => (commandDb ? commandDb.transaction('rw', commandDb.chat_messages, async () => {
        assertSource();
        const row = await commandDb.chat_messages.get(message.record_id);
        assertPendingRow(row);
        if (row.pg_create_command?.json !== command.json) throw new Error('Pending message changed before delivery. Refresh before retrying.');
        if (row.pg_create_command.e1?.i_event) return row.pg_create_command;
        await commandDb.chat_messages.update(message.record_id, { pg_create_command: next });
        return next;
      }) : next),
    });
    await validateFrozen(command);
    payload = e1MessageRequestBody(command);
    assertSource();
  }
  const result = await createTowerPgChannelMessage(context.workspaceId, message.channel_id,
    payload, { ...pgRequestOptions(context), assertCanSend: assertSource }).catch(async (error) => {
    if (command.e1 && ['stale_epoch', 'record_id_conflict', 'authority_changed'].includes(error?.code)) {
      // An earlier attempt may have been accepted with its acknowledgement lost. Reconcile
      // the SAME operation through the author-scoped receipt before any re-encryption.
      const reconciled = await reconcileE1MessageCreate(context, message, command, error, createTowerE1Transport(context, e1Api()));
      if (reconciled) return reconciled;
      if (error.code === 'authority_changed') {
        // Tower checks the policy generation before the epoch, so a key change made on another
        // device arrives as authority_changed. Re-seal only after a verified refresh shows the
        // active policy advanced past this command and this device holds its key; a paused,
        // fenced, removed, rolled-back or unchanged state keeps the frozen command and the draft.
        const sealedGeneration = Number(verifyWriteManifestEvent(payload.e1.m_event).header.policy_generation);
        const { active } = await refreshE1WriteAuthority(context, { keyring: e1Mode.keyring });
        assertSource();
        await options.assertCanSend?.();
        assertSource();
        if (!(Number(active.policy_generation) > sealedGeneration)) throw error;
      }
      // Definitely not accepted: drop the frozen ciphertext so the next retry re-encrypts the
      // kept draft under the current epoch, keeping the record/thread ids and our prior attempts.
      if (commandDb) {
        await commandDb.transaction('rw', commandDb.chat_messages, async () => {
          const row = await commandDb.chat_messages.get(message.record_id);
          if (row?.pg_create_command?.json !== command.json) return;
          await commandDb.chat_messages.update(message.record_id, {
            pg_create_command: null,
            pg_e1_superseded: { thread_uuid: command.e1.thread_uuid, attempts: e1CommandAttempts(command) },
          });
        });
      }
      throw new E1Refusal('stale_epoch', 'The workspace key changed. Your message was kept and will be re-encrypted on retry.');
    }
    throw error;
  });
  const threadById = new Map();
  const returnedThreadId = trimText(result.thread?.id || result.message?.thread_id);
  if (returnedThreadId) {
    threadById.set(returnedThreadId, {
      ...result.thread,
      source_message_id: trimText(result.thread?.source_message_id)
        || trimText(parentMessage?.record_id)
        || (!threadId ? trimText(result.message?.id) : ''),
    });
  }
  if (threadId && parentMessage?.record_id && !threadById.has(threadId)) {
    threadById.set(threadId, {
      id: threadId,
      source_message_id: parentMessage.record_id,
    });
  }
  const messageForMapping = threadId && !trimText(result.message?.thread_id)
    ? { ...result.message, thread_id: threadId }
    : result.message;
  const mapped = mapPgMessageToLocal(messageForMapping, {
    workspaceOwnerNpub: context.workspaceOwnerNpub,
    senderNpub: store?.session?.npub,
    threadById,
  });
  if (!command.e1) return mapped;
  // Only the exact revision this command sealed gets the local plaintext; a reconciled
  // earlier revision stays pending until the decrypt pass verifies it.
  const accepted = overlayAcceptedPlaintext(mapped, payload.e1.m_event, {
    body: trimText(messageBody),
    title: mapped.pg_thread_id && !mapped.parent_message_id ? (threadTitle || trimText(messageBody) || 'Untitled thread') : '',
    pg_metadata: { ...(message.pg_metadata || {}) },
  });
  if (command.e1.instruction_withheld && mapped.pg_e1?.m_event?.id === payload.e1.m_event.id) {
    return { ...accepted, e1_instruction: withheldInstructionState({ m_event_id: payload.e1.m_event.id, recipients: command.e1.recipients }) };
  }
  // A sent I gets a visible outcome from the split receipt: admitted, stale (terminal;
  // explicit resend allowed) or unconfirmed.
  const sentIEvent = mapped.pg_e1?.m_event?.id === payload.e1.m_event.id ? command.e1.i_event : null;
  const receipt = result.e1_receipts?.instruction
    || (mapped.pg_e1?.i_event ? { status: mapped.pg_e1.instruction_status, i_event_id: mapped.pg_e1.i_event.id } : null);
  return { ...accepted, e1_instruction: instructionStateFor(sentIEvent, { mEvent: payload.e1.m_event, receipt }) };
}

// Resolved at use time: only encrypted-workspace paths need these ENC-03 routes.
const e1Api = () => ({ submitTowerPgE1Instruction, getTowerPgE1Receipt });

/** Every write attempt of this message command: the current one and any re-encrypted ones. */
function e1CommandAttempts(command) {
  const manifest = verifyWriteManifestEvent(JSON.parse(command.json).e1.m_event);
  return [...(command.e1.superseded_attempts || []), { m_event_id: JSON.parse(command.json).e1.m_event.id, operation_uuid: manifest.operation_uuid }];
}

/**
 * After stale_epoch / record_id_conflict / authority_changed, asks NStack's
 * author-scoped receipt store whether any attempt of THIS command was accepted.
 * Returns the stored message (adopting the earlier attempt), null when no attempt
 * was accepted, and throws (keeping the frozen command) when the answer is uncertain.
 */
async function reconcileE1MessageCreate(context, message, command, cause, transport) {
  for (const attempt of e1CommandAttempts(command).reverse()) {
    let receipt;
    try {
      receipt = await transport.getReceipt(context.workspaceId, attempt.operation_uuid);
    } catch (error) {
      if (Number(error?.status) === 404) continue;
      throw new E1Refusal('stale_epoch', 'Checking whether your message was already delivered. It was kept and will be retried.');
    }
    const content = receipt?.content_receipt;
    if (!content) continue;
    if (content.m_event_id !== attempt.m_event_id || content.record_uuid !== message.record_id) {
      throw new Error('This message operation was recorded for different content. Recovery is required.');
    }
    try {
      const stored = await getTowerPgMessage(context.workspaceId, message.record_id, pgRequestOptions(context));
      return { ...stored, e1_receipts: { content, instruction: receipt.instruction_receipt || null } };
    } catch {
      throw new E1Refusal('stale_epoch', 'Your message was already delivered. It will appear after the next refresh.');
    }
  }
  if (cause?.code === 'record_id_conflict') throw new Error('This message id is already used. Recovery is required.');
  return null;
}

/**
 * Explicit user resend of an agent instruction the server reported as expired
 * (terminal `instruction_stale`) over this account's accepted message.
 */
export async function resendTowerPgMessageInstructionFromLocal(store, message, { transport = null, db = null } = {}) {
  if (message?.e1_instruction?.state === 'withheld') return askAgainWithheldE1Instruction(store, message, { transport, db });
  const context = resolveTowerPgWorkspaceContext(store);
  const e1Mode = await resolveE1WriteMode(context);
  if (!e1Mode.encrypted) refuseUnsupportedE1Operation('Resending agent instructions');
  const iEvent = await buildE1InstructionResend({ row: message, keyring: e1Mode.keyring, signer: await getE1Signer(context) });
  // Tower requires the policy fence; it is exactly the verified generation this I was signed under (I[17]).
  const expectedPolicyGeneration = Number(parseInstructionEvent(iEvent).policy_generation);
  const receipt = await (transport || createTowerE1Transport(context, e1Api())).submitInstructionResend(context.workspaceId, { i_event: iEvent, expected_policy_generation: expectedPolicyGeneration });
  return { ...message, e1_instruction: instructionStateFor(iEvent, { mEvent: message.pg_e1.m_event, receipt }) };
}

/**
 * Explicit Ask again for an instruction this device held back after re-sealing the
 * message under a changed key. Signs Tower's deferred initial I once, persists it
 * before transmission and resends those exact bytes on every retry.
 */
async function askAgainWithheldE1Instruction(store, message, { transport, db }) {
  const sourceDbKey = getCurrentWorkspaceDbKey();
  const workspaceDb = db || getWorkspaceDb();
  const context = resolveTowerPgWorkspaceContext(store);
  const assertSource = () => {
    const current = resolveTowerPgWorkspaceContext(store);
    if (getCurrentWorkspaceDbKey() !== sourceDbKey || (!db && getWorkspaceDb() !== workspaceDb)
      || message.pg_workspace_id !== context.workspaceId
      || ['workspaceId', 'baseUrl', 'appNpub', 'sessionNpub', 'generation'].some(key => current[key] !== context[key])) {
      throw new Error('Workspace changed before the agent could be asked. Try again in its original workspace.');
    }
  };
  const e1Mode = await resolveE1WriteMode(context);
  if (!e1Mode.encrypted) refuseUnsupportedE1Operation('Asking agents again');
  assertSource();
  const signer = await getE1Signer(context);
  const mEvent = message.pg_e1?.m_event;
  const withheld = mEvent ? await readWithheldInstruction(workspaceDb, {
    workspaceId: context.workspaceId, recordId: message.record_id, mEventId: mEvent.id, authorPubkey: signer.pubkeyHex,
  }) : null;
  assertE1DeferredInstructionRow({ row: message, withheld, signer });
  let iEvent = withheld.i_event;
  if (!iEvent) {
    const { active } = await refreshE1WriteAuthority(context, { keyring: e1Mode.keyring });
    assertSource();
    const signed = await buildE1DeferredInstruction({ row: message, withheld, signer, activeGeneration: active.policy_generation });
    assertSource();
    iEvent = await attachWithheldInstruction(workspaceDb, { recordId: message.record_id, mEventId: mEvent.id, iEvent: signed });
  }
  assertSource();
  // The required fence is the generation the initial I was signed under (I[17] == M.H[11]).
  const expectedPolicyGeneration = Number(parseInstructionEvent(iEvent).policy_generation);
  let receipt;
  try {
    receipt = await (transport || createTowerE1Transport(context, e1Api())).submitInstructionResend(context.workspaceId, { i_event: iEvent, expected_policy_generation: expectedPolicyGeneration });
  } catch (error) {
    // Tower answers an identical retry from its stored receipt before any fence, so this
    // refusal means the request was not admitted and can never be under the newer key.
    if (error?.code === 'authority_changed') {
      throw new E1Refusal('authority_changed', 'The workspace key changed again, so the agent cannot be asked about this message. Send your request as a new message.');
    }
    throw error;
  }
  return { ...message, e1_instruction: instructionStateFor(iEvent, { mEvent, receipt }) };
}

export async function branchTowerPgThreadFromMessage(store, message, { clientRequestId, recipientNpub = '', parentThreadId: parentThreadIdOverride = '' } = {}) {
  const context = resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Branching threads');
  const channelId = trimText(message?.channel_id);
  const parentThreadId = trimText(parentThreadIdOverride || message?.pg_effective_thread_id || message?.pg_thread_id);
  const branchPointMessageId = trimText(message?.record_id);
  if (!context.workspaceId || !channelId || !parentThreadId || !branchPointMessageId) {
    throw new Error('Tower PG branch source is not ready');
  }
  const result = await createTowerPgThreadBranch(context.workspaceId, channelId, parentThreadId, {
    branch_point_message_id: branchPointMessageId,
    client_request_id: trimText(clientRequestId),
    metadata: {
      source: 'flightdeck_branch',
      ...(trimText(recipientNpub) ? { inherited_agent_recipient_npub: trimText(recipientNpub) } : {}),
    },
  }, pgRequestOptions(context));
  return mapPgThreadToLocal(result.thread, {
    workspaceOwnerNpub: context.workspaceOwnerNpub,
    senderNpub: store?.session?.npub,
  });
}

export async function updateTowerPgThreadTitleFromLocal(store, threadRow, title) {
  const context = resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Thread titles');
  const threadId = trimText(threadRow?.pg_thread_id || threadRow?.record_id);
  if (!threadId) throw new Error('Thread id is required');
  const intendedTitle = trimText(title);
  const diagnosticOperation = createDiagnosticOperation('thread-rename');
  const requestOptions = { ...pgRequestOptions(context), diagnosticOperation };
  const updateTitle = (rowVersion) => updateTowerPgThread(context.workspaceId, threadId, {
    title: intendedTitle,
    ...(Number(rowVersion) > 0 ? { row_version: Number(rowVersion) } : {}),
  }, requestOptions);
  let result;
  let recovered = false;
  try {
    try {
      result = await updateTitle(threadRow?.pg_thread_version || threadRow?.version);
    } catch (error) {
      if (!isStalePgRowVersionError(error)) throw error;
      emitDiagnostic({ ...diagnosticOperation, source: 'browser', code: 'recovery', level: 'info', stage: 'refresh',
        outcome: 'attempt', errorCode: 'stale_row_version', status: error.status });
      const refreshed = await getTowerPgThread(context.workspaceId, threadId, requestOptions);
      const refreshedVersion = Number(refreshed?.thread?.row_version || refreshed?.thread?.version);
      if (!Number.isInteger(refreshedVersion) || refreshedVersion < 1) {
        throw new Error('Tower PG thread refresh did not return a row version.');
      }
      result = await updateTitle(refreshedVersion);
      recovered = true;
    }
    finishDiagnosticOperation(diagnosticOperation, recovered ? 'recovered' : 'succeeded');
  } catch (error) {
    finishDiagnosticOperation(diagnosticOperation, 'failed', error);
    throw error;
  }
  const acceptedVersion = Number(result.thread?.row_version || threadRow?.pg_thread_version || threadRow?.version || 1);
  return {
    ...threadRow,
    title: trimText(result.thread?.title) || intendedTitle,
    ...(threadRow?.pg_record_type === 'thread' ? { version: acceptedVersion } : {}),
    pg_thread_version: acceptedVersion,
    updated_at: result.thread?.updated_at || threadRow?.updated_at,
  };
}

export async function updateTowerPgMessageFromLocal(store, message, { body, mentions = [] } = {}) {
  const context = resolveTowerPgWorkspaceContext(store);
  const messageId = trimText(message?.record_id);
  const channelId = trimText(message?.channel_id);
  const threadId = trimText(message?.pg_thread_id || message?.thread_id);
  const rowVersion = Number(message?.version);
  const revisedBody = trimText(body);
  if (!context.workspaceId || !messageId || !channelId) throw new Error('Tower PG message is not ready');
  if (!Number.isInteger(rowVersion) || rowVersion < 1) throw new Error('Tower PG message revision is missing');
  // First pilot: encrypted message edits are not qualified (contract scope); refuse and keep the edit.
  await refuseInEncryptedWorkspace(context, 'Editing encrypted messages');
  const messageSignature = await buildAgentInstructionSignature({
    body: revisedBody,
    workspaceId: context.workspaceId,
    channelId,
    threadId,
    messageId,
    revision: rowVersion + 1,
  });
  const result = await updateTowerPgMessage(context.workspaceId, messageId, {
    body: revisedBody,
    row_version: rowVersion,
    mentions: Array.isArray(mentions) ? mentions : [],
    message_signature: messageSignature,
  }, pgRequestOptions(context));
  const threadById = new Map();
  if (threadId) {
    threadById.set(threadId, {
      id: threadId,
      source_message_id: trimText(message?.parent_message_id) || messageId,
    });
  }
  return mapPgMessageToLocal(result.message, {
    workspaceOwnerNpub: context.workspaceOwnerNpub,
    senderNpub: store?.session?.npub,
    threadById,
  });
}

export async function deleteTowerPgMessageFromLocal(store, message) {
  const context = resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Deleting encrypted messages');
  if (!context.workspaceId || !message?.record_id) throw new Error('Tower PG message is not ready');
  const deleteMessage = async (targetMessage) => deleteTowerPgMessage(context.workspaceId, targetMessage.record_id, {
    rowVersion: targetMessage.version || undefined,
    ...pgRequestOptions(context),
  });
  let result;
  try {
    result = await deleteMessage(message);
  } catch (error) {
    if (isMissingPgMessageDeleteError(error)) {
      const acceptedMessage = Array.isArray(store?.messages)
        ? store.messages.find((candidate) => (
          candidate?.pg_backend === true
          && candidate.record_state !== 'deleted'
          && candidate.record_id !== message.record_id
          && trimText(candidate.pg_client_record_id) === message.record_id
        ))
        : null;
      if (acceptedMessage?.record_id) {
        const retryResult = await deleteMessage(acceptedMessage);
        return {
          ...mapPgMessageToLocal(retryResult.message, {
            workspaceOwnerNpub: context.workspaceOwnerNpub,
            senderNpub: store?.session?.npub,
          }),
          record_state: 'deleted',
        };
      }
      const now = new Date().toISOString();
      return {
        ...message,
        owner_npub: message.owner_npub || context.workspaceOwnerNpub,
        record_state: 'deleted',
        sync_status: 'synced',
        version: (Number(message.version) || 1) + 1,
        updated_at: now,
        pg_backend: true,
        pg_record_type: message.pg_record_type || 'message',
        pg_workspace_id: message.pg_workspace_id || context.workspaceId,
      };
    }
    throw error;
  }
  return {
    ...mapPgMessageToLocal(result.message, {
      workspaceOwnerNpub: context.workspaceOwnerNpub,
      senderNpub: store?.session?.npub,
    }),
    record_state: 'deleted',
  };
}

export async function deleteTowerPgThreadFromLocal(store, parentMessage) {
  const context = resolveTowerPgWorkspaceContext(store);
  await refuseInEncryptedWorkspace(context, 'Deleting encrypted threads');
  const threadId = trimText(parentMessage?.pg_thread_id);
  if (!context.workspaceId || !threadId) throw new Error('Tower PG thread is not ready');
  const result = await deleteTowerPgThread(context.workspaceId, threadId, {
    ...pgRequestOptions(context),
  });
  return result.thread;
}

export async function archiveTowerPgThreadFromLocal(store, parentMessage, archived = true) {
  const context = resolveTowerPgWorkspaceContext(store);
  const threadId = trimText(parentMessage?.pg_thread_id || parentMessage?.record_id);
  if (!context.workspaceId || !threadId) throw new Error('Tower PG thread is not ready');
  const result = await archiveTowerPgThread(context.workspaceId, threadId, {
    archived,
    ...pgRequestOptions(context),
  });
  return result.thread;
}

export async function writeTowerPgContext(store, operation, input) {
  const context = resolveTowerPgWorkspaceContext(store);
  const id = encodeURIComponent(input.componentId || '');
  const routes = {
    create: ['POST', ''], update: ['PATCH', `/${id}`],
    attach: ['POST', `/${id}/references`],
    unlink: ['DELETE', `/${id}/references/${encodeURIComponent(input.referenceId || '')}`],
    delete: ['POST', `/${id}/delete`],
  };
  const route = routes[operation];
  if (!route || !input.scopeId || operation !== 'create' && !input.componentId
    || operation === 'unlink' && !input.referenceId) throw new Error('Invalid context command');
  // No optimistic hierarchy, offline queue or inferred delete confirmation.
  return requestTowerPgContext(context.workspaceId, input.scopeId, route[1], {
    ...pgRequestOptions(context), method: route[0], body: input.body,
  });
}
