let socketServer = null;

/**
 * Registers the active Socket.IO server instance for non-circular service-layer emissions.
 */
export function setSocketServer(io) {
  socketServer = io;
}

/**
 * Emits a real-time event scoped strictly to the authenticated user's room.
 */
export function emitToUser(userId, event, payload) {
  if (!userId || !event || !socketServer) return;
  try {
    socketServer.to(`user:${userId}`).emit(event, payload);
  } catch {
    // Non-fatal emit guard when no transport is attached
  }
}
