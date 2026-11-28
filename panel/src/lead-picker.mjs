// Pure helpers for the Telegram lead session picker. The picker reads the
// service `/sessions` route; a host RPC timeout must stay a local retry note,
// not replace the whole panel with an error banner.

export const isTransientHostError = (error) => Boolean(error && (
  error.code === 'HOST_TIMEOUT' || error.code === 'HOST_UNAVAILABLE'
));

export const sessionListErrorText = (error) => {
  if (!error) return '';
  if (isTransientHostError(error)) {
    return 'The OpenChamber host did not answer in time; the sessions list will retry.';
  }
  if (error.code === 'NO_SERVICE') return 'The local service is not approved yet.';
  if (error.code === 'DISABLED') return 'The extension is paused in Settings → Extensions.';
  if (error.code === 'SERVICE_FAILED') return 'The local service failed to start. Check the OpenChamber logs.';
  if (error.code === 'REQUEST_FAILED') return 'The service did not answer; it may have restarted.';
  return error.message || String(error);
};
