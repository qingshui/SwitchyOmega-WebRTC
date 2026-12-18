(() => {
  'use strict';

  const blockedGlobals = [
    'RTCPeerConnection',
    'webkitRTCPeerConnection',
    'mozRTCPeerConnection',
    'RTCDataChannel',
    'RTCSessionDescription',
    'RTCIceCandidate',
  ];

  for (const name of blockedGlobals) {
    if (!(name in globalThis)) continue;
    try {
      Object.defineProperty(globalThis, name, {
        value: undefined,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    } catch {
      try {
        globalThis[name] = undefined;
      } catch {
        // Ignore non-configurable host properties
      }
    }
  }
})();
