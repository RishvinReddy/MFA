import React, { useEffect, useRef, useState } from 'react';
import { Mic, Loader2, ShieldAlert, CheckCircle2, Info, RefreshCw } from 'lucide-react';
import { desktopApi } from '../services/desktopApi';
import { blobsToWavBlob } from '../utils/audioWav';

interface VoiceChallengePanelProps {
  mode: 'ENROLL' | 'VERIFY';
  sessionId?: string;
  enrollmentToken?: string;
  onSuccess: (nextStep?: string | null) => void;
  onCancel: () => void;
}

const REQUIRED_SAMPLES = 5;
const RECORD_MS = 3800;

export const VoiceChallengePanel: React.FC<VoiceChallengePanelProps> = ({
  mode,
  sessionId,
  enrollmentToken,
  onSuccess,
  onCancel,
}) => {
  const [consentAccepted, setConsentAccepted] = useState(mode === 'VERIFY');
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [nonce, setNonce] = useState<string | null>(null);
  const [phrase, setPhrase] = useState<string>('Fetching challenge phrase...');
  const [sampleTokens, setSampleTokens] = useState<string[]>([]);
  const [recording, setRecording] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const cleanupAudio = () => {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try {
        recorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  };

  const fetchPhrase = async () => {
    setErrorMsg(null);
    try {
      const ch = await desktopApi.generateChallenge('VOICE', { sessionId, enrollmentToken });
      setChallengeId(ch.challengeId);
      setNonce(ch.nonce);
      setPhrase(ch.phrase || 'BioShield protects my identity');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to fetch voice challenge phrase.');
    }
  };

  useEffect(() => {
    void fetchPhrase();
    return () => {
      cleanupAudio();
    };
  }, []);

  const recordWavSample = async (): Promise<Blob> => {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone capture API is unavailable in this runtime.');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
    });
    streamRef.current = stream;

    const chunks: Blob[] = [];
    const recorder = new MediaRecorder(stream);
    recorderRef.current = recorder;

    return new Promise<Blob>((resolve, reject) => {
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onerror = () => {
        cleanupAudio();
        reject(new Error('Microphone recording failed.'));
      };
      recorder.onstop = async () => {
        cleanupAudio();
        try {
          const wav = await blobsToWavBlob(chunks);
          resolve(wav);
        } catch (err: any) {
          reject(new Error(`Audio encoding failed: ${err?.message || 'decode error'}`));
        }
      };

      recorder.start();
      setTimeout(() => {
        if (recorder.state !== 'inactive') {
          recorder.stop();
        }
      }, RECORD_MS);
    });
  };

  const handleRecordAndSubmit = async () => {
    setErrorMsg(null);
    if (mode === 'ENROLL' && !consentAccepted) {
      setErrorMsg('Please accept explicit biometric consent before recording voice samples.');
      return;
    }
    if (!challengeId || !nonce) {
      setErrorMsg('Missing active voice challenge. Fetch a fresh phrase first.');
      return;
    }

    setRecording(true);
    try {
      const wavBlob = await recordWavSample();
      setRecording(false);
      setProcessing(true);

      if (mode === 'ENROLL') {
        const validated = await desktopApi.validateVoiceSample(
          wavBlob,
          challengeId,
          nonce,
          true,
          enrollmentToken
        );
        const updated = [...sampleTokens, validated.sample];
        setSampleTokens(updated);

        if (updated.length >= REQUIRED_SAMPLES) {
          await desktopApi.finalizeVoiceEnrollment(updated, true, enrollmentToken);
          onSuccess(null);
        } else {
          await fetchPhrase();
        }
      } else {
        if (!sessionId) throw new Error('Missing login challenge session ID.');
        const res = await desktopApi.verifyVoiceChallenge(sessionId, challengeId, nonce, wavBlob);
        if (res.success && res.status === 'VOICE_VERIFIED') {
          onSuccess(res.next || 'MFA');
        } else {
          const reason =
            res.evidences?.[0]?.metadata?.reason ||
            'Voice verification rejected. Speak the exact phrase clearly.';
          setErrorMsg(reason);
          await fetchPhrase();
        }
      }
    } catch (err: any) {
      setErrorMsg(
        err?.name === 'NotAllowedError'
          ? 'Microphone permission denied. Allow microphone access in Windows privacy settings.'
          : err?.message || 'Voice recording/verification error.'
      );
      await fetchPhrase();
    } finally {
      setRecording(false);
      setProcessing(false);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-slate-900">
            {mode === 'ENROLL'
              ? `Voice Biometric Enrollment (${sampleTokens.length}/${REQUIRED_SAMPLES} Samples)`
              : 'Voice Speaker & Phrase Verification'}
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Recorded locally as 16-bit PCM WAV (~3.8s) and compared server-side with ECAPA-TDNN speaker verification.
          </p>
        </div>
        <button
          type="button"
          disabled={recording || processing}
          onClick={() => void fetchPhrase()}
          className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          New Phrase
        </button>
      </div>

      <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-900 flex items-start gap-2.5">
        <Info className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
        <span>
          <strong>Audio PAD Disclosure:</strong> Voice verification combines random challenge-phrase transcript matching with ECAPA speaker similarity; deepfake/replay anti-spoofing is not yet certified.
        </span>
      </div>

      <div className="p-5 rounded-xl bg-slate-950 text-white text-center space-y-2 border border-slate-800">
        <div className="text-[11px] font-mono uppercase tracking-wider text-blue-300">
          Speak this exact security phrase clearly
        </div>
        <div className="text-lg font-bold tracking-tight text-white">“{phrase}”</div>
        {mode === 'ENROLL' && (
          <div className="flex justify-center gap-1.5 pt-2">
            {Array.from({ length: REQUIRED_SAMPLES }, (_, idx) => (
              <span
                key={idx}
                className={`h-2 w-8 rounded-full ${
                  idx < sampleTokens.length ? 'bg-emerald-400' : 'bg-slate-700'
                }`}
              />
            ))}
          </div>
        )}
      </div>

      {mode === 'ENROLL' && (
        <label className="flex items-start gap-2.5 p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-700 cursor-pointer">
          <input
            type="checkbox"
            checked={consentAccepted}
            onChange={(e) => setConsentAccepted(e.target.checked)}
            className="mt-0.5 rounded border-slate-300 text-blue-600"
          />
          <span>
            I consent to storing an encrypted ECAPA speaker voiceprint on the BioShield backend derived from 5 spoken phrase samples.
          </span>
        </label>
      )}

      {errorMsg && (
        <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
        <button
          type="button"
          onClick={() => {
            cleanupAudio();
            onCancel();
          }}
          className="px-4 py-2 rounded-xl border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
        >
          Cancel
        </button>

        <button
          type="button"
          disabled={recording || processing || !challengeId}
          onClick={() => void handleRecordAndSubmit()}
          className={`inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-bold text-white shadow-sm transition disabled:opacity-50 ${
            recording ? 'bg-rose-600' : 'bg-blue-600 hover:bg-blue-700'
          }`}
        >
          {recording ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              Recording (3.8s)... Speak Now
            </>
          ) : processing ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              Verifying Voice Sample...
            </>
          ) : (
            <>
              <Mic className="w-4 h-4" />
              {mode === 'ENROLL'
                ? `Record Sample ${sampleTokens.length + 1} of ${REQUIRED_SAMPLES}`
                : 'Record & Verify Voice'}
            </>
          )}
        </button>
      </div>
    </div>
  );
};
