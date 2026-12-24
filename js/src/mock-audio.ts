import { NearcordError, TurnCancelledError } from './errors.ts';
import { assertAudioSdp } from './live.ts';

type SpeechHandler = (text: string, signal: AbortSignal) => void | Promise<void>;

/** The app owns the offerer and the original source track. */
interface PeerAudio {
    readonly peer: RTCPeerConnection;
    readonly track: MediaStreamTrack;
    /** Play a local sample into the supplied track when the mock receives a speech request. */
    readonly onSpeech?: SpeechHandler;
}

/** Use just onSpeech for offline playback. Add a peer and track for a real browser WebRTC exchange. */
export type MockLiveAudio =
    | PeerAudio
    | { readonly onSpeech: SpeechHandler; readonly peer?: never; readonly track?: never };

/** A slow playback handler must not retain an ended call or produce a late transcript. */
export async function playMockSpeech(play: SpeechHandler, text: string, stop: AbortSignal, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(30_000);
    const active = AbortSignal.any(signal ? [stop, signal, timeout] : [stop, timeout]);
    if (active.aborted) throw new TurnCancelledError();
    let interrupt: () => void;
    const cancelled = new Promise<never>((_, reject) => {
        interrupt = () =>
            reject(
                timeout.aborted
                    ? new NearcordError('Mock speech timed out.', { code: 'timeout' })
                    : new TurnCancelledError(),
            );
        active.addEventListener('abort', interrupt, { once: true });
    });
    try {
        await Promise.race([
            cancelled,
            Promise.resolve().then(() => {
                if (active.aborted) throw new TurnCancelledError();
                return play(text, active);
            }),
        ]);
    } finally {
        active.removeEventListener('abort', interrupt!);
    }
}

// ICE gathering updates the default connection address and media ports as well
// as candidate lines. Keep the session id, codecs, ICE credentials and DTLS fingerprint.
function offerIdentity(description: string) {
    return description
        .split(/\r?\n/)
        .filter((line) => !/^(?:a=(?:candidate:|end-of-candidates|rtcp:)|c=)/.test(line))
        .map((line) => line.replace(/^(m=\S+) \d+ /, '$1 * '))
        .join('\r\n');
}

function waitForIce(peer: RTCPeerConnection, stopped: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        function finish(error?: Error) {
            clearTimeout(timer);
            peer.removeEventListener('icegatheringstatechange', ready);
            stopped.removeEventListener('abort', cancel);
            if (error) reject(error);
            else resolve();
        }
        const ready = () => {
            if (peer.iceGatheringState === 'complete') finish();
        };
        const cancel = () => finish(new TurnCancelledError());
        const timer = setTimeout(
            () => finish(new NearcordError('Local audio gathering timed out.', { code: 'timeout' })),
            5000,
        );
        peer.addEventListener('icegatheringstatechange', ready);
        stopped.addEventListener('abort', cancel, { once: true });
        if (stopped.aborted) cancel();
        else ready();
    });
}

/** Only negotiate the offer on the caller's own browser peer. Never dial an address embedded in supplied SDP. */
export class MockAudioLink {
    readonly #peer: RTCPeerConnection;
    readonly #offerer: RTCPeerConnection;
    readonly #offer: string;
    readonly #track: MediaStreamTrack;
    readonly #stopped = new AbortController();

    constructor({ peer, track }: PeerAudio, offer: string) {
        const description = peer.localDescription;
        if (
            description?.type !== 'offer' ||
            offerIdentity(description.sdp) !== offerIdentity(offer) ||
            peer.getConfiguration().iceServers?.length ||
            track.kind !== 'audio' ||
            track.readyState !== 'live'
        ) {
            throw new TypeError('Expected the current local offer, no ICE servers and a live audio fixture.');
        }
        this.#offerer = peer;
        this.#offer = offerIdentity(description.sdp);
        this.#peer = new RTCPeerConnection({ iceServers: [] });
        this.#track = track.clone();
    }

    async answer(signal?: AbortSignal): Promise<string> {
        const stop = () => this.close();
        signal?.addEventListener('abort', stop, { once: true });
        try {
            if (signal?.aborted) throw new TurnCancelledError();
            await waitForIce(this.#offerer, this.#stopped.signal);
            const description = this.#offerer.localDescription;
            if (description?.type !== 'offer' || offerIdentity(description.sdp) !== this.#offer) {
                throw new TypeError('Local audio offer changed during setup.');
            }
            this.#peer.addTrack(this.#track, new MediaStream([this.#track]));
            await this.#peer.setRemoteDescription(description);
            await this.#peer.setLocalDescription(await this.#peer.createAnswer());
            await waitForIce(this.#peer, this.#stopped.signal);
            const sdp = this.#peer.localDescription?.sdp;
            if (!sdp || !/^a=candidate:/m.test(sdp))
                throw new NearcordError('No local audio candidates.', { code: 'live_unavailable' });
            assertAudioSdp(sdp);
            return sdp;
        } catch (error) {
            const stopped = this.#stopped.signal.aborted;
            this.close();
            if (stopped) throw new TurnCancelledError();
            throw error;
        } finally {
            signal?.removeEventListener('abort', stop);
        }
    }

    close() {
        if (this.#stopped.signal.aborted) return;
        this.#stopped.abort();
        this.#peer.close();
        this.#track.stop();
    }
}
