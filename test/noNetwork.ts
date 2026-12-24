const realFetch = globalThis.fetch;

// Tests may only talk to a server they started themselves on 127.0.0.1.
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password) {
    throw new Error('Network access is disabled in tests');
  }
  // A redirect could lead off this machine.
  return realFetch(input, { ...init, redirect: 'error' });
};
