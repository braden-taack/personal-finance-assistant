/** Lets the transport tell the lock gate that the server says "locked" (idle timeout, or locked from another tab). */
type Listener = () => void;
const listeners = new Set<Listener>();
export const onLocked = (fn: Listener) => (listeners.add(fn), () => void listeners.delete(fn));
export const emitLocked = () => listeners.forEach((l) => l());
