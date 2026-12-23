import fsp from 'node:fs/promises';

export async function isDirectory(dir) {
  try {
    const st = await fsp.stat(dir);
    return st.isDirectory();
  } catch {
    return false;
  }
}

// Pick the session a run should use. Resuming adopts the session's workspace
// when it still exists; otherwise the current directory is kept and noted.
export async function startSession({
  store,
  cwd,
  provider = '',
  model = '',
  resumeId = null,
  continueLatest = false,
}) {
  let session = null;
  let resumed = false;
  const notices = [];

  if (resumeId) {
    session = await store.load(resumeId);
    resumed = true;
  } else if (continueLatest) {
    const latest = await store.latest();
    if (latest) {
      session = latest;
      resumed = true;
    }
  }

  if (session) {
    if (session.cwd && session.cwd !== cwd) {
      if (await isDirectory(session.cwd)) {
        cwd = session.cwd;
        notices.push({ level: 'info', text: `Resumed in the session's workspace: ${cwd}` });
      } else {
        notices.push({
          level: 'warning',
          text: `The session's workspace (${session.cwd}) no longer exists; continuing in ${cwd}.`,
        });
        session.cwd = cwd;
      }
    } else if (!session.cwd) {
      session.cwd = cwd;
    }
  } else {
    session = await store.newSession({ cwd, provider, model });
  }

  return { session, cwd, resumed, notices };
}
