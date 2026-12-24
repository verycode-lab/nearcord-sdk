import { NearcordError } from './errors.ts';
import type { TurnEvent } from './types.ts';

/** One consumer per turn. An unread event stream must never exhaust the application heap. */
export function createTurnEventChannel() {
    const queue: { event: TurnEvent; size: number }[] = [];
    let bytes = 0;
    let state: 'undecided' | 'reading' | 'result' | 'released' = 'undecided';
    let terminal: TurnEvent | undefined;
    let wake: (() => void) | undefined;
    const clear = () => {
        queue.length = 0;
        bytes = 0;
    };

    function push(event: TurnEvent) {
        if (terminal || state === 'released') return;
        if (event.type === 'done' || event.type === 'error') {
            terminal = event;
        } else if (state !== 'result') {
            const size = JSON.stringify(event).length * 2;
            if (queue.length >= 1024 || bytes + size > 4 * 1024 * 1024) {
                clear();
                terminal = {
                    type: 'error',
                    error: new NearcordError('Turn event consumer fell behind.', {
                        code: 'event_buffer_overflow',
                    }),
                };
            } else {
                queue.push({ event, size });
                bytes += size;
            }
        }
        wake?.();
        wake = undefined;
    }

    const iterable: AsyncIterable<TurnEvent> = {
        [Symbol.asyncIterator]() {
            if (state === 'reading' || state === 'released') throw new TypeError('Turn events have one consumer.');
            state = 'reading';
            return (async function* () {
                try {
                    while (true) {
                        const next = queue.shift();
                        if (next) {
                            bytes -= next.size;
                            yield next.event;
                        } else if (terminal) {
                            yield terminal;
                            return;
                        } else {
                            await new Promise<void>((resolve) => {
                                wake = resolve;
                            });
                        }
                    }
                } finally {
                    clear();
                    state = 'released';
                }
            })();
        },
    };
    function resultRequested() {
        if (state === 'undecided') {
            clear();
            state = 'result';
        }
    }
    return { push, iterable, resultRequested };
}
