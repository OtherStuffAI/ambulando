# Browser transfers

Files and chat keep their existing storage operations through 8 MiB. Larger selections require a ready version 1 multipart capability for the original PG workspace and channel. The adapter also supports Core app resource rows with an explicit app, table and key. A PG channel is never substituted for a Core row. No app schema or typed record migration is implied.

NStack decides access, encryption eligibility, size, quota, expiry, integrity and publication. The browser caps known sizes at 5 GiB, requires 8 MiB parts and declines unsupported direct transports. E1 cannot use multipart. Configure provider CORS for the web origin, PUT and x-amz-checksum-sha256. Allow authenticated GET, POST and DELETE with the app identity and Range headers on NStack, and expose Content-Range, Content-Length and Accept-Ranges. Private grants stay in memory and bypass app diagnostics. The browser or provider can still display network requests in its own tools.

## Recovery

Dexie holds isolated jobs, original destinations, mutation IDs, digests and progress. A worker hashes one slice at a time. Three file slots and three concurrent part slots are shared in a tab. Web Locks coordinate ownership of each job across tabs. Progress counts accepted PUT bodies and is reconciled against server parts on resume. The measured rate starts again on each attempt. Network failures back off, and reconnect wakes pending retries. A lost create response can be recovered using the same mutation. A lost completion response is checked against session status before completing again.

Keep the page open for upload. A browser may suspend a background tab. On reopening, granted file handles can resume automatically. Dragged files and expired permissions can require reselection. The original name, size and full digest must match before previously uploaded bytes can be reused. Pause retains a session. Cancel requests an abort, and cleanup errors remain visible. Dismissing a cleanup error only removes local state. Server expiry and physical cleanup remain NStack responsibilities.

Files persist an uncertain publication state before submitting the typed create command. Check the original destination before making another file if acknowledgement is lost. Transfers never posts chat messages or appends a File version. Attach restores a completed upload to its original composer. The existing send operation publishes it.

Only a stopped recording has a complete browser container. Large chat recordings are saved in IndexedDB as files and can be exported before dismissal. Attach restores the existing voice draft with transcription pending. Sending uses the typed audio note operation. An unsupported server can refuse publication, leaving the local copy available. Recording in progress is not crash recoverable. Wi-Fi controls require a browser that exposes the network type. Browser storage eviction or clearing site data can remove local recordings and progress.

## Reads and verification

Disk streaming needs a writable file picker. Playback needs an active build service worker, transferable streams and browser codec support. Each media request is scoped to its initiating tab. The page signs the range and transfers the response stream to the worker without caching it. Close the preview to abort. Legacy storage and encrypted reads retain their original routes for small objects.

Run the repository build before the Playwright transfer spec. It uses a sparse 700 MiB local file, simulated storage, the browser worker, IndexedDB, app controls and a synthetic seekable WAV. These checks cannot attest deployed CORS, actual provider integrity, restart durability, physical cleanup or production ACL enforcement.
