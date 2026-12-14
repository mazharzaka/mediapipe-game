import { io } from "socket.io-client";

// Read configuration from environment variables or query param (?server=...)
const urlParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
const queryServer = urlParams ? urlParams.get('server') : null;

// VITE_API_URL: defaults to window.location.origin for same-origin API calls on LAN/Phone
export const API_URL =
  import.meta.env.VITE_API_URL?.trim() ||
  (typeof window !== 'undefined' ? window.location.origin : '');

// VITE_SOCKET_URL: if empty, defaults to window.location.origin (same-origin LAN / tunnel)
const envSocketUrl = import.meta.env.VITE_SOCKET_URL?.trim();

export const PUBLIC_URL = import.meta.env.VITE_PUBLIC_URL || '';

export const SERVER_URL =
  queryServer ||
  (envSocketUrl && envSocketUrl.length > 0
    ? envSocketUrl
    : (typeof window !== 'undefined' ? window.location.origin : ''));

export const socket = io(SERVER_URL, {
  autoConnect: true,
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 500,
  reconnectionDelayMax: 2000,
  timeout: 20000,
});
