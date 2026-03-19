export interface LocalApiTransport {
  request: (pathOrUrl: string, init?: RequestInit) => Promise<Response>;
  openWebSocket: (pathOrUrl: string) => Promise<WebSocket> | WebSocket;
}

let authRedirectInFlight = false;

function isAbsoluteUrl(pathOrUrl: string): boolean {
  return /^https?:\/\//i.test(pathOrUrl) || /^wss?:\/\//i.test(pathOrUrl);
}

function toAbsoluteWsUrl(pathOrUrl: string): string {
  if (/^wss?:\/\//i.test(pathOrUrl)) {
    return pathOrUrl;
  }

  if (/^https?:\/\//i.test(pathOrUrl)) {
    return pathOrUrl.replace(/^http/i, 'ws');
  }

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const normalizedPath = pathOrUrl.startsWith('/')
    ? pathOrUrl
    : `/${pathOrUrl}`;
  return `${protocol}//${window.location.host}${normalizedPath}`;
}

const defaultTransport: LocalApiTransport = {
  request: (pathOrUrl, init = {}) => fetch(pathOrUrl, init),
  openWebSocket: (pathOrUrl) => new WebSocket(toAbsoluteWsUrl(pathOrUrl)),
};

let transport: LocalApiTransport = defaultTransport;

function canAutoRedirectToPasswordLogin(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }

  const hostname = window.location.hostname;
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1'
  ) {
    return false;
  }

  return !window.location.pathname.startsWith('/__vk_auth/');
}

function redirectToPasswordLogin() {
  if (!canAutoRedirectToPasswordLogin() || authRedirectInFlight) {
    return;
  }

  authRedirectInFlight = true;
  const target = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  window.location.assign(target || '/');
}

async function shouldRedirectAfterUnauthorizedWsClose(): Promise<boolean> {
  if (!canAutoRedirectToPasswordLogin()) {
    return false;
  }

  try {
    const response = await fetch('/api/health', {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
    });
    return response.status === 401;
  } catch {
    return false;
  }
}

export function setLocalApiTransport(nextTransport: LocalApiTransport | null) {
  transport = nextTransport ?? defaultTransport;
}

export async function makeLocalApiRequest(
  pathOrUrl: string,
  init: RequestInit = {}
): Promise<Response> {
  const response = await transport.request(pathOrUrl, init);
  if (response.status === 401 && isLocalApiPath(pathOrUrl)) {
    redirectToPasswordLogin();
  }
  return response;
}

export async function openLocalApiWebSocket(
  pathOrUrl: string
): Promise<WebSocket> {
  const ws = await transport.openWebSocket(pathOrUrl);

  if (isLocalApiPath(pathOrUrl)) {
    let hasAnyMessage = false;

    ws.addEventListener(
      'message',
      () => {
        hasAnyMessage = true;
      },
      { once: true }
    );

    ws.addEventListener(
      'close',
      () => {
        if (hasAnyMessage) {
          return;
        }

        void (async () => {
          if (await shouldRedirectAfterUnauthorizedWsClose()) {
            redirectToPasswordLogin();
          }
        })();
      },
      { once: true }
    );
  }

  return ws;
}

export function isLocalApiPath(pathOrUrl: string): boolean {
  if (isAbsoluteUrl(pathOrUrl)) {
    const url = new URL(pathOrUrl);
    return url.pathname.startsWith('/api/');
  }

  const normalizedPath = pathOrUrl.startsWith('/')
    ? pathOrUrl
    : `/${pathOrUrl}`;
  return normalizedPath.startsWith('/api/');
}

export function toPathAndQuery(pathOrUrl: string): string {
  if (isAbsoluteUrl(pathOrUrl)) {
    const url = new URL(pathOrUrl);
    return `${url.pathname}${url.search}`;
  }

  return pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`;
}
