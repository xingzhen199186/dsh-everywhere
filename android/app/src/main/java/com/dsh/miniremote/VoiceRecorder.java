package com.dsh.miniremote;

import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Base64;
import android.util.Log;

import java.io.ByteArrayOutputStream;

/**
 * 原生 16kHz 单声道 16-bit PCM WAV 录音器（供网页端 window.MiniAudio 调用）。
 *
 * 为什么走原生 AudioRecord 而不依赖 WebView getUserMedia：
 * - dsh-everywhere 常见家庭局域网明文 HTTP 连接（http://192.168.x.x），Chromium WebView
 *   在非安全上下文直接禁用 getUserMedia；原生录音不受 HTTPS 限制，且直接输出 DeepSeek ASR
 *   所需的 16kHz 单声道 16-bit LE WAV（上限 120 秒，约 3.84 MB）。
 */
final class VoiceRecorder {
    static final int SAMPLE_RATE = 16000;
    static final int MAX_SECONDS = 120;
    static final int MAX_PCM_BYTES = SAMPLE_RATE * 2 * MAX_SECONDS;

    interface Listener {
        void onLevel(float level);
        void onLimitReached(String opId);
        void onResult(String opId, String wavBase64);
        void onError(String opId, String code);
    }

    private final Object lock = new Object();
    private Session active;

    private static final class Session {
        final String opId;
        final Listener listener;
        final AudioRecord record;
        final int readShorts;
        final ByteArrayOutputStream pcm = new ByteArrayOutputStream(SAMPLE_RATE * 4);
        volatile boolean stopping;
        volatile boolean cancelled;
        volatile boolean limitNotified;
        Thread thread;

        Session(String opId, Listener listener, AudioRecord record, int readShorts) {
            this.opId = opId;
            this.listener = listener;
            this.record = record;
            this.readShorts = readShorts;
        }
    }

    boolean start(String opId, Listener listener) {
        cancel();
        int minBuf = AudioRecord.getMinBufferSize(
                SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        if (minBuf <= 0) {
            minBuf = SAMPLE_RATE / 5 * 2;
        }
        int bufBytes = Math.max(minBuf * 2, 4096);
        AudioRecord record = createRecord(bufBytes);
        if (record == null) {
            return false;
        }
        final Session session = new Session(opId, listener, record, Math.max(640, bufBytes / 4));
        try {
            record.startRecording();
        } catch (Exception err) {
            Log.w("MiniAudio", "startRecording failed", err);
            safeRelease(record);
            return false;
        }
        synchronized (lock) {
            active = session;
        }
        session.thread = new Thread(new Runnable() {
            @Override
            public void run() {
                captureLoop(session);
            }
        }, "mini-voice-rec");
        session.thread.start();
        return true;
    }

    void stop(String opId) {
        Session target;
        synchronized (lock) {
            if (active == null || !active.opId.equals(opId)) {
                return;
            }
            target = active;
            target.stopping = true;
        }
        try {
            target.record.stop();
        } catch (Exception ignored) {
        }
    }

    void cancel() {
        Session target;
        synchronized (lock) {
            target = active;
            active = null;
        }
        if (target == null) {
            return;
        }
        target.cancelled = true;
        target.stopping = true;
        try {
            target.record.stop();
        } catch (Exception ignored) {
        }
    }

    private AudioRecord createRecord(int bufBytes) {
        int[] sources = new int[] {
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                MediaRecorder.AudioSource.MIC,
        };
        for (int source : sources) {
            AudioRecord candidate = null;
            try {
                candidate = new AudioRecord(
                        source,
                        SAMPLE_RATE,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT,
                        bufBytes);
                if (candidate.getState() == AudioRecord.STATE_INITIALIZED) {
                    return candidate;
                }
            } catch (Exception err) {
                Log.w("MiniAudio", "AudioRecord init failed for source=" + source, err);
            }
            safeRelease(candidate);
        }
        return null;
    }

    private void captureLoop(Session session) {
        short[] samples = new short[session.readShorts];
        byte[] frameBytes = new byte[session.readShorts * 2];
        long lastLevelMs = 0L;
        try {
            while (!session.stopping && !session.cancelled) {
                int count = session.record.read(samples, 0, samples.length);
                if (count < 0) {
                    break;
                }
                if (count == 0) {
                    continue;
                }
                int remainingShorts = (MAX_PCM_BYTES - session.pcm.size()) / 2;
                int take = Math.min(count, Math.max(0, remainingShorts));
                double sumSq = 0.0;
                for (int i = 0; i < take; i++) {
                    short s = samples[i];
                    frameBytes[i * 2] = (byte) (s & 0xff);
                    frameBytes[i * 2 + 1] = (byte) ((s >>> 8) & 0xff);
                    double norm = s / 32768.0;
                    sumSq += norm * norm;
                }
                if (take > 0) {
                    session.pcm.write(frameBytes, 0, take * 2);
                }
                long now = System.currentTimeMillis();
                if (now - lastLevelMs >= 40L && take > 0) {
                    lastLevelMs = now;
                    double rms = Math.sqrt(sumSq / take);
                    double db = rms > 1e-6 ? 20.0 * Math.log10(rms) : -90.0;
                    float level = (float) Math.max(0.0, Math.min(1.0, (db + 55.0) / 43.0));
                    session.listener.onLevel(level);
                }
                if (session.pcm.size() >= MAX_PCM_BYTES) {
                    if (!session.limitNotified) {
                        session.limitNotified = true;
                        session.listener.onLimitReached(session.opId);
                    }
                    break;
                }
            }
        } catch (Exception err) {
            Log.w("MiniAudio", "captureLoop error", err);
            if (!session.cancelled) {
                clearIfActive(session);
                safeRelease(session.record);
                session.listener.onError(session.opId, "failed");
                return;
            }
        }
        safeRelease(session.record);
        clearIfActive(session);
        if (session.cancelled) {
            return;
        }
        byte[] pcmBytes = session.pcm.toByteArray();
        if (pcmBytes.length == 0) {
            session.listener.onResult(session.opId, "");
            return;
        }
        byte[] wav = wrapWav(pcmBytes);
        String b64 = Base64.encodeToString(wav, Base64.NO_WRAP);
        session.listener.onResult(session.opId, b64);
    }

    private void clearIfActive(Session session) {
        synchronized (lock) {
            if (active == session) {
                active = null;
            }
        }
    }

    private static void safeRelease(AudioRecord record) {
        if (record == null) {
            return;
        }
        try {
            record.stop();
        } catch (Exception ignored) {
        }
        try {
            record.release();
        } catch (Exception ignored) {
        }
    }

    /** 拼标准 44 字节 RIFF/WAVE 头（16kHz、单声道、16-bit PCM）。 */
    static byte[] wrapWav(byte[] pcmBytes) {
        int dataLen = pcmBytes.length;
        byte[] out = new byte[44 + dataLen];
        out[0] = 'R'; out[1] = 'I'; out[2] = 'F'; out[3] = 'F';
        putLe32(out, 4, 36 + dataLen);
        out[8] = 'W'; out[9] = 'A'; out[10] = 'V'; out[11] = 'E';
        out[12] = 'f'; out[13] = 'm'; out[14] = 't'; out[15] = ' ';
        putLe32(out, 16, 16);
        putLe16(out, 20, 1);
        putLe16(out, 22, 1);
        putLe32(out, 24, SAMPLE_RATE);
        putLe32(out, 28, SAMPLE_RATE * 2);
        putLe16(out, 32, 2);
        putLe16(out, 34, 16);
        out[36] = 'd'; out[37] = 'a'; out[38] = 't'; out[39] = 'a';
        putLe32(out, 40, dataLen);
        System.arraycopy(pcmBytes, 0, out, 44, dataLen);
        return out;
    }

    private static void putLe16(byte[] dst, int offset, int v) {
        dst[offset] = (byte) (v & 0xff);
        dst[offset + 1] = (byte) ((v >>> 8) & 0xff);
    }

    private static void putLe32(byte[] dst, int offset, int v) {
        dst[offset] = (byte) (v & 0xff);
        dst[offset + 1] = (byte) ((v >>> 8) & 0xff);
        dst[offset + 2] = (byte) ((v >>> 16) & 0xff);
        dst[offset + 3] = (byte) ((v >>> 24) & 0xff);
    }
}
