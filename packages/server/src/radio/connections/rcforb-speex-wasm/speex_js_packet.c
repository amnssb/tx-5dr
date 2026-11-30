/*
 * libspeex 1.2.1 export layer for RCForb V7 (narrowband 8 kHz).
 *
 * Adds a packet-level decode that drains the whole SpeexBits buffer,
 * mirroring NSpeex.SpeexDecoder.Decode(packet) used by RemoteHams.
 * Single-frame export is kept for regression with 38-byte frames.
 */

#include <stdlib.h>
#include <string.h>

#include "speex/speex.h"
#include "speex/speex_bits.h"

static const SpeexMode *nb_mode(void) {
    return speex_lib_get_mode(SPEEX_MODEID_NB);
}

static int decoder_frame_size(void *state) {
    int frame_size = 0;
    speex_decoder_ctl(state, SPEEX_GET_FRAME_SIZE, &frame_size);
    return frame_size;
}

/* ---- decoder ---- */

void *speex_js_decoder_create(int sample_rate, int enhanced) {
    (void)sample_rate; /* narrowband is fixed at 8 kHz */
    void *state = speex_decoder_init(nb_mode());
    if (!state) return NULL;
    int enh = enhanced ? 1 : 0;
    speex_decoder_ctl(state, SPEEX_SET_ENH, &enh);
    return state;
}

/* Experimental: create a decoder for an explicit Speex mode (0=NB,1=WB,2=UWB). */
void *speex_js_decoder_create_mode(int mode_id, int enhanced) {
    const SpeexMode *mode = speex_lib_get_mode(mode_id);
    if (!mode) return NULL;
    void *state = speex_decoder_init(mode);
    if (!state) return NULL;
    int enh = enhanced ? 1 : 0;
    speex_decoder_ctl(state, SPEEX_SET_ENH, &enh);
    return state;
}

int speex_js_decoder_frame_size(void *state) {
    return state ? decoder_frame_size(state) : 0;
}

void speex_js_decoder_destroy(void *state) {
    if (state) speex_decoder_destroy(state);
}

/* Decode a single Speex frame (legacy behaviour, 38-byte frames). */
/* Debug helper: bits available after reading a payload. */
int speex_js_bits_remaining(const void *data, int len) {
    SpeexBits bits;
    speex_bits_init(&bits);
    speex_bits_read_from(&bits, (char *)data, len);
    int r = speex_bits_remaining(&bits);
    speex_bits_destroy(&bits);
    return r;
}

/* Debug helper: decode one frame and report remaining bits. */
int speex_js_decode_debug(void *state, const void *data, int len,
                          short *out, int *remaining) {
    SpeexBits bits;
    speex_bits_init(&bits);
    speex_bits_read_from(&bits, (char *)data, len);
    int n = speex_decode_int(state, &bits, out);
    if (remaining) *remaining = speex_bits_remaining(&bits);
    speex_bits_destroy(&bits);
    return n;
}

int speex_js_decode(void *state, const void *data, int len, short *out) {
    if (!state || !data || !out || len <= 0) return -3;
    SpeexBits bits;
    speex_bits_init(&bits);
    speex_bits_read_from(&bits, (char *)data, len);
    int rc = speex_decode_int(state, &bits, out);
    speex_bits_destroy(&bits);
    if (rc < 0) return rc;
    /* libspeex returns 0 on success; the decoder always writes frame_size samples. */
    return decoder_frame_size(state);
}

/*
 * Decode every frame in one RCForb 188-byte payload.
 * out must hold max_samples shorts (800 = 5 x 160).
 * *truncated is set to 1 when the packet has more frames than max_samples.
 * Returns total samples decoded, or negative on setup error.
 */
int speex_js_decode_packet(void *state, const void *data, int len,
                           short *out, int max_samples, int *truncated) {
    if (truncated) *truncated = 0;
    if (!state || !data || !out || len <= 0 || max_samples <= 0) return -3;

    SpeexBits bits;
    speex_bits_init(&bits);
    speex_bits_read_from(&bits, (char *)data, len);

    int frame_size = decoder_frame_size(state);
    if (frame_size <= 0) {
        speex_bits_destroy(&bits);
        return -3;
    }

    int total = 0;
    int more_frames = 0;

    while (speex_bits_remaining(&bits) > 0) {
        if (total + frame_size > max_samples) {
            /* The buffer is full. Probe one more frame to distinguish a real
             * overflow from a packet that ends exactly at the capacity: the
             * terminator (submode 15) makes speex_decode_int return -1, same
             * as NSpeex's while (Decode == 0) loop stopping on non-zero. */
            more_frames = 1;
            break;
        }
        int before = speex_bits_remaining(&bits);
        int rc = speex_decode_int(state, &bits, out + total);
        if (rc < 0) break; /* terminator (-1) or corrupt stream (-2) */
        /* libspeex returns 0 on success and always writes frame_size samples. */
        total += frame_size;
        if (speex_bits_remaining(&bits) >= before) break; /* no progress guard */
    }

    /* A full buffer counts as truncated only when the next frame would have
     * succeeded. Probe by re-reading the packet and skipping decoded frames. */
    if (truncated) {
        if (!more_frames) {
            *truncated = 0;
        } else {
            /* Re-read the packet through a fresh decoder state: the caller's
             * state has already consumed the frames in `out`, and mixing a
             * fresh SpeexBits with a spent decoder state reads garbage. */
            void *probe_state = speex_decoder_init(nb_mode());
            SpeexBits probe;
            int enh = 0;
            speex_decoder_ctl(probe_state, SPEEX_SET_ENH, &enh);
            short scratch[320]; /* >= one NB frame (160 samples) */
            speex_bits_init(&probe);
            speex_bits_read_from(&probe, (char *)data, len);
            int decoded = 0;
            int real_more = 0;
            while (decoded * frame_size < total) {
                if (speex_decode_int(probe_state, &probe, scratch) != 0) break;
                decoded++;
            }
            if (decoded * frame_size >= total) {
                real_more = (speex_decode_int(probe_state, &probe, scratch) == 0);
            }
            speex_bits_destroy(&probe);
            speex_decoder_destroy(probe_state);
            *truncated = real_more;
        }
    }
    speex_bits_destroy(&bits);
    return total;
}

/* Debug: report absolute bit position after each decoded frame. */
int speex_js_packet_trace(void *state, const void *data, int len,
                          short *out, int max_samples, int *positions, int max_positions) {
    if (!state || !data || !out || len <= 0) return -3;
    SpeexBits bits;
    speex_bits_init(&bits);
    speex_bits_read_from(&bits, (char *)data, len);
    int frame_size = decoder_frame_size(state);
    int total = 0, frames = 0;
    while (speex_bits_remaining(&bits) > 0 && total + frame_size <= max_samples && frames < max_positions) {
        int before = speex_bits_remaining(&bits);
        int rc = speex_decode_int(state, &bits, out + total);
        if (rc < 0) break;
        total += frame_size;
        positions[frames++] = bits.charPtr * 8 + bits.bitPtr;
        if (speex_bits_remaining(&bits) >= before) break;
    }
    speex_bits_destroy(&bits);
    return frames;
}

/* Experimental: drain the packet without byte alignment (bit-contiguous frames). */
int speex_js_decode_packet_noalign(void *state, const void *data, int len,
                                   short *out, int max_samples, int *truncated) {
    if (truncated) *truncated = 0;
    if (!state || !data || !out || len <= 0 || max_samples <= 0) return -3;
    SpeexBits bits;
    speex_bits_init(&bits);
    speex_bits_read_from(&bits, (char *)data, len);
    int frame_size = decoder_frame_size(state);
    if (frame_size <= 0) { speex_bits_destroy(&bits); return -3; }
    int total = 0, hit_cap = 0;
    while (speex_bits_remaining(&bits) > 0) {
        if (total + frame_size > max_samples) { hit_cap = 1; break; }
        int before = speex_bits_remaining(&bits);
        int rc = speex_decode_int(state, &bits, out + total);
        if (rc < 0) break;
        total += frame_size;
        if (speex_bits_remaining(&bits) >= before) break;
    }
    if (max_samples < total + frame_size && speex_bits_remaining(&bits) > 0) hit_cap = 1;
    if (truncated) *truncated = hit_cap;
    speex_bits_destroy(&bits);
    return total;
}

/* ---- encoder (P2 TX path, kept in the same build) ---- */

void *speex_js_encoder_create(int sample_rate, int quality, int complexity, int vbr) {
    void *state = speex_encoder_init(nb_mode());
    if (!state) return NULL;
    int rate = sample_rate ? sample_rate : 8000;
    int q = quality;
    int c = complexity;
    int v = vbr ? 1 : 0;
    speex_encoder_ctl(state, SPEEX_SET_SAMPLING_RATE, &rate);
    speex_encoder_ctl(state, SPEEX_SET_QUALITY, &q);
    speex_encoder_ctl(state, SPEEX_SET_COMPLEXITY, &c);
    speex_encoder_ctl(state, SPEEX_SET_VBR, &v);
    return state;
}

int speex_js_encoder_frame_size(void *state) {
    int frame_size = 0;
    if (state) speex_encoder_ctl(state, SPEEX_GET_FRAME_SIZE, &frame_size);
    return frame_size;
}

void speex_js_encoder_destroy(void *state) {
    if (state) speex_encoder_destroy(state);
}

int speex_js_encode(void *state, const short *in, int samples,
                    void *out, int out_len) {
    if (!state || !in || !out || samples <= 0 || out_len <= 0) return -3;
    SpeexBits bits;
    speex_bits_init(&bits);
    int rc = speex_encode_int(state, (spx_int16_t *)in, &bits);
    if (rc < 0) {
        speex_bits_destroy(&bits);
        return rc;
    }
    int written = speex_bits_write(&bits, (char *)out, out_len);
    speex_bits_destroy(&bits);
    return written;
}
