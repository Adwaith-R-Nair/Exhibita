import { afterEach } from 'vitest';

// The tests run on in-memory stand-ins, so a whole file can finish without giving the event loop a turn. The
// test runner fails a run when a file does not let its answers through for 60 seconds, which a busy machine
// reaches. One turn after each test is enough. Kept from before any test installs fake timers.
const turn = setImmediate;
afterEach(() => new Promise<void>((done) => { turn(done); }));
