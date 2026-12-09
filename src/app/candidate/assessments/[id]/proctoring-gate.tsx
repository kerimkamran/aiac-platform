"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { Card, Icon } from "@/components/ui";
import { buttonClass } from "@/components/ui/Button";
import { AssessmentRunner, type RunnerSection } from "./runner";
import type { SectionTimer } from "@/lib/section-timer";
import type { Dict } from "@/i18n/en";
import type { Lang } from "@/i18n";
import { CoverDetector, FRAME_SAMPLE_MS, isFrameBlank } from "@/lib/integrity";
import { useIntegrityLog, type LogIntegrityAction } from "./use-integrity-log";

// Size of the frame sampled for the covered-camera check: small on purpose,
// only the overall brightness and spread matter.
const SAMPLE_W = 32;
const SAMPLE_H = 24;

// Set when the candidate allows the camera on the "ready to begin" page, so
// the camera starts by itself when the timed part opens. The browser keeps the
// permission for the rest of the visit.
export const cameraConsentKey = (caId: string) => `vantage-camera-${caId}`;

// Picks a video format this browser can actually record. Safari on iPhone
// records MP4, not WebM; if nothing is supported the exam goes ahead without a
// recording and the reviewer sees that none was made.
function pickRecordingFormat(): { mime: string; ext: "webm" | "mp4" } | null {
  if (typeof MediaRecorder === "undefined") return null;
  const options: { mime: string; ext: "webm" | "mp4" }[] = [
    { mime: "video/webm;codecs=vp8", ext: "webm" },
    { mime: "video/webm", ext: "webm" },
    { mime: "video/mp4", ext: "mp4" },
  ];
  return options.find((o) => MediaRecorder.isTypeSupported(o.mime)) ?? null;
}

// Uploading the recording must never hold up the submit for long: the answers
// are already saved on the server. Parts are small (see below), so this only
// covers the last one, not the whole recording.
const UPLOAD_TIMEOUT_MS = 8_000;

// CAN-B-12: the whole exam's video used to sit in memory and go up as one file
// only when the candidate pressed Submit -- the biggest request of the exam,
// at the worst moment, and lost entirely if the page closed first. Instead the
// recorder is restarted every SEGMENT_MS, so each part is a complete, playable
// file of its own that is uploaded while the exam is still going.
const SEGMENT_MS = 60_000;

export function ProctoredAssessmentRunner({
  saveDraftAction,
  serverNowMs,
  serverDraft,
  caId,
  title,
  description,
  deadlineMs,
  totalQuestions,
  sections,
  submitAction,
  watermarkLabel,
  storageBackend,
  contentLanguage,
  lang,
  text,
  logIntegrityAction,
  sectionTimers,
  startSectionAction,
  followUpsEnabled,
  followUps,
  requestFollowUpAction,
}: {
  followUpsEnabled?: boolean;
  followUps?: Record<string, string>;
  requestFollowUpAction?: (questionId: string, answer: string) => Promise<string | null>;
  logIntegrityAction?: LogIntegrityAction;
  sectionTimers?: Record<string, SectionTimer>;
  startSectionAction?: (sectionId: string) => Promise<number | null>;
  saveDraftAction?: (answers: Record<string, string>) => Promise<boolean>;
  serverNowMs?: number;
  serverDraft?: Record<string, string> | null;
  caId: string;
  title: string;
  description: string;
  deadlineMs: number;
  totalQuestions: number;
  sections: RunnerSection[];
  submitAction: (formData: FormData) => Promise<void | { error: string }>;
  watermarkLabel: string;
  storageBackend: "supabase" | "local";
  contentLanguage?: string | null;
  lang: Lang;
  text: Dict["candidate"];
}) {
  const [stage, setStage] = useState<"consent" | "requesting" | "recording" | "error">("consent");
  const [errorMsg, setErrorMsg] = useState("");
  const mediaRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const rotateTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAtRef = useRef<number>(0);
  const formatRef = useRef<{ mime: string; ext: "webm" | "mp4" } | null>(null);
  const userIdRef = useRef<string | null>(null);
  const partRef = useRef(0);
  const pendingRef = useRef<Set<Promise<void>>>(new Set());
  const savedPartsRef = useRef(0);
  const stoppedRef = useRef(false);

  // Live integrity flags (Batch 31, UAT U2). Once the exam is showing, the
  // camera is watched: the track ending or going mute, the device being
  // unplugged, and a covered lens (sampled frames that are black or flat).
  // The candidate sees a warning at once and can turn the camera back on;
  // the test keeps running and the reviewer gets the events.
  const logIntegrity = useIntegrityLog(logIntegrityAction);
  const questionIdxRef = useRef(0);
  const onQuestionIndexChange = useCallback((i: number) => {
    questionIdxRef.current = i;
  }, []);
  const [camera, setCamera] = useState<"ok" | "lost" | "covered">("ok");
  const cameraRef = useRef<"ok" | "lost" | "covered">("ok");
  const [restoring, setRestoring] = useState(false);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const [streamVersion, setStreamVersion] = useState(0);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const detachTrackRef = useRef<(() => void) | null>(null);
  const coverRef = useRef(new CoverDetector());

  const setCameraState = useCallback(
    (next: "ok" | "lost" | "covered", reason: string) => {
      const prev = cameraRef.current;
      if (prev === next) return;
      cameraRef.current = next;
      setCamera(next);
      const questionIndex = questionIdxRef.current;
      if (next === "lost") logIntegrity({ kind: "camera_lost", questionIndex, details: { reason } });
      else if (next === "covered") logIntegrity({ kind: "camera_covered", questionIndex, details: { reason } });
      else logIntegrity({ kind: "camera_restored", questionIndex, details: { reason } });
    },
    [logIntegrity]
  );

  // Listens to the camera track. A replaced stream detaches the old listeners.
  const watchTrack = useCallback(
    (stream: MediaStream) => {
      detachTrackRef.current?.();
      const track = stream.getVideoTracks()[0];
      if (!track) return;
      const onEnded = () => {
        if (!stoppedRef.current) setCameraState("lost", "ended");
      };
      const onMute = () => {
        if (!stoppedRef.current) setCameraState("lost", "muted");
      };
      const onUnmute = () => {
        if (!stoppedRef.current && cameraRef.current === "lost") setCameraState("ok", "unmuted");
      };
      track.addEventListener("ended", onEnded);
      track.addEventListener("mute", onMute);
      track.addEventListener("unmute", onUnmute);
      detachTrackRef.current = () => {
        track.removeEventListener("ended", onEnded);
        track.removeEventListener("mute", onMute);
        track.removeEventListener("unmute", onUnmute);
      };
    },
    [setCameraState]
  );

  // Uploads one finished part and records it, so the reviewer sees every part
  // that made it to the server even if a later one is lost.
  const uploadPart = useCallback(
    (blob: Blob, part: number, partStartedAt: number) => {
      const format = formatRef.current;
      const userId = userIdRef.current;
      if (!format || !userId || blob.size === 0) return;
      const job = (async () => {
        const supabase = createClient();
        const contentType = format.mime.split(";")[0];
        const path = `${userId}/${caId}/part-${String(part).padStart(3, "0")}-${partStartedAt}.${format.ext}`;
        const { error: uploadError } = await supabase.storage.from("proctoring").upload(path, blob, { contentType, upsert: false });
        if (uploadError) return;
        const { error: rowError } = await supabase.from("proctoring_recordings").insert({
          candidate_assessment_id: caId,
          storage_path: path,
          consent_given_at: new Date(startedAtRef.current || partStartedAt).toISOString(),
          duration_seconds: Math.max(1, Math.round((Date.now() - partStartedAt) / 1000)),
        });
        if (!rowError) savedPartsRef.current += 1;
      })().catch(() => {});
      pendingRef.current.add(job);
      void job.finally(() => pendingRef.current.delete(job));
    },
    [caId]
  );

  // Starts a fresh recorder on the open camera stream. Its own chunks become
  // one playable file when it stops.
  const startPart = useCallback(() => {
    const stream = mediaRef.current;
    const format = formatRef.current;
    if (!stream || !format || stoppedRef.current) return;
    // A camera that has gone (unplugged, permission revoked) cannot be
    // recorded: wait for "Turn camera back on" instead of throwing every
    // minute. The camera-lost flag is raised by the track listeners.
    if (!stream.getVideoTracks().some((t) => t.readyState === "live")) return;
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, { mimeType: format.mime });
    } catch {
      return;
    }
    const chunks: Blob[] = [];
    const partStartedAt = Date.now();
    let part = 0;
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    recorder.onstop = () => uploadPart(new Blob(chunks, { type: format.mime.split(";")[0] }), part, partStartedAt);
    recorder.onerror = () => {};
    try {
      recorder.start(1000);
    } catch {
      return;
    }
    part = partRef.current += 1;
    recorderRef.current = recorder;
  }, [uploadPart]);

  const stopPart = useCallback(() => {
    const recorder = recorderRef.current;
    recorderRef.current = null;
    try {
      if (recorder && recorder.state !== "inactive") recorder.stop();
    } catch {}
  }, []);

  const requestAccess = useCallback(async () => {
    setStage("requesting");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      mediaRef.current = stream;
      watchTrack(stream);
      startedAtRef.current = Date.now();
      stoppedRef.current = false;

      const format = pickRecordingFormat();
      formatRef.current = format;
      if (storageBackend === "supabase" && format) {
        const supabase = createClient();
        const {
          data: { user },
        } = await supabase.auth.getUser();
        userIdRef.current = user?.id ?? null;
        startPart();
        rotateTimerRef.current = setInterval(() => {
          stopPart();
          startPart();
        }, SEGMENT_MS);
      }

      setStage("recording");
    } catch {
      setErrorMsg(text.gate.blocked);
      setStage("error");
    }
  }, [storageBackend, startPart, stopPart, text.gate.blocked, watchTrack]);

  // "Turn camera back on": asks for the camera again, swaps the stream in and
  // starts a new recording part. Logged as camera_restored.
  const restoreCamera = useCallback(async () => {
    setRestoring(true);
    setRestoreFailed(false);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      if (stoppedRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      detachTrackRef.current?.();
      stopPart();
      mediaRef.current?.getTracks().forEach((t) => t.stop());
      mediaRef.current = stream;
      watchTrack(stream);
      coverRef.current.reset();
      setStreamVersion((v) => v + 1);
      if (storageBackend === "supabase" && formatRef.current) {
        startPart();
        if (!rotateTimerRef.current) {
          rotateTimerRef.current = setInterval(() => {
            stopPart();
            startPart();
          }, SEGMENT_MS);
        }
      }
      if (cameraRef.current === "ok") {
        logIntegrity({ kind: "camera_restored", questionIndex: questionIdxRef.current, details: { reason: "restarted" } });
      } else {
        setCameraState("ok", "restarted");
      }
    } catch {
      setRestoreFailed(true);
    } finally {
      setRestoring(false);
    }
  }, [logIntegrity, setCameraState, startPart, stopPart, storageBackend, watchTrack]);

  // The hidden preview used for frame sampling follows the current stream.
  useEffect(() => {
    const video = videoRef.current;
    if (stage !== "recording" || !video || !mediaRef.current) return;
    if (video.srcObject !== mediaRef.current) video.srcObject = mediaRef.current;
    void video.play().catch(() => {});
  }, [stage, streamVersion]);

  // Every few seconds: is the track still there, and is the picture a real one?
  useEffect(() => {
    if (stage !== "recording") return;
    let canvas: HTMLCanvasElement | null = null;
    const check = () => {
      if (stoppedRef.current) return;
      const track = mediaRef.current?.getVideoTracks()[0];
      if (!track || track.readyState === "ended") {
        setCameraState("lost", "ended");
        return;
      }
      if (cameraRef.current === "lost" || track.muted || document.hidden) return;
      const video = videoRef.current;
      if (!video || video.readyState < 2 || !video.videoWidth) return;
      try {
        canvas ??= document.createElement("canvas");
        canvas.width = SAMPLE_W;
        canvas.height = SAMPLE_H;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(video, 0, 0, SAMPLE_W, SAMPLE_H);
        const verdict = coverRef.current.sample(isFrameBlank(ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data));
        if (verdict === "covered") setCameraState("covered", "dark_frames");
        else if (verdict === "uncovered" && cameraRef.current === "covered") setCameraState("ok", "picture_back");
      } catch {
        // A frame that cannot be read is not evidence of anything.
      }
    };
    const timer = setInterval(check, FRAME_SAMPLE_MS);
    const onDeviceChange = () => {
      void navigator.mediaDevices
        ?.enumerateDevices()
        .then((devices) => {
          const track = mediaRef.current?.getVideoTracks()[0];
          if (!devices.some((d) => d.kind === "videoinput") || !track || track.readyState === "ended") {
            if (!stoppedRef.current) setCameraState("lost", "device_removed");
          }
        })
        .catch(() => {});
    };
    navigator.mediaDevices?.addEventListener?.("devicechange", onDeviceChange);
    return () => {
      clearInterval(timer);
      navigator.mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
    };
  }, [stage, setCameraState]);

  // Allowed earlier on the "ready to begin" page: start by itself.
  useEffect(() => {
    let consented = false;
    try {
      consented = sessionStorage.getItem(cameraConsentKey(caId)) === "1";
    } catch {}
    // eslint-disable-next-line react-hooks/set-state-in-effect -- starts the camera once after mount
    if (consented) void requestAccess();
  }, [caId, requestAccess]);

  // The camera never keeps running once the candidate leaves the exam
  // (Save and exit, closing the tab, navigating away). The part in progress
  // is still handed to the uploader on the way out.
  useEffect(() => {
    const stop = () => {
      stoppedRef.current = true;
      if (rotateTimerRef.current) clearInterval(rotateTimerRef.current);
      rotateTimerRef.current = null;
      stopPart();
      detachTrackRef.current?.();
      mediaRef.current?.getTracks().forEach((t) => t.stop());
    };
    window.addEventListener("pagehide", stop);
    return () => {
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, [stopPart]);

  const stopAndUpload = useCallback(async () => {
    const durationSeconds = startedAtRef.current ? Math.round((Date.now() - startedAtRef.current) / 1000) : 0;
    stoppedRef.current = true;
    if (rotateTimerRef.current) clearInterval(rotateTimerRef.current);
    rotateTimerRef.current = null;

    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      const stopped = new Promise<void>((resolve) => recorder.addEventListener("stop", () => resolve(), { once: true }));
      stopPart();
      await Promise.race([stopped, new Promise<void>((r) => setTimeout(r, 3000))]);
    }

    // Non-fatal: submit anyway if the last part is slow or fails.
    await Promise.race([
      Promise.allSettled(Array.from(pendingRef.current)),
      new Promise<void>((r) => setTimeout(r, UPLOAD_TIMEOUT_MS)),
    ]);

    detachTrackRef.current?.();
    mediaRef.current?.getTracks().forEach((t) => t.stop());

    // Nothing reached the server (local-only setting, unsupported browser, or
    // every upload failed): still leave a row so the reviewer can see a
    // session took place with consent, and for how long.
    if (savedPartsRef.current === 0) {
      try {
        const supabase = createClient();
        await supabase.from("proctoring_recordings").insert({
          candidate_assessment_id: caId,
          storage_path: null,
          consent_given_at: new Date(startedAtRef.current || Date.now()).toISOString(),
          duration_seconds: durationSeconds,
        });
      } catch {
        // Non-fatal.
      }
    }
  }, [caId, stopPart]);

  const wrappedSubmitAction = useCallback(
    async (formData: FormData) => {
      await stopAndUpload();
      return submitAction(formData);
    },
    [stopAndUpload, submitAction]
  );

  if (stage === "consent" || stage === "requesting" || stage === "error") {
    return (
      <div className="p-6 lg:p-10 max-w-lg mx-auto">
        <Card className="p-8">
          <div className="w-12 h-12 rounded-card bg-accent-soft grid place-items-center mb-5">
            <Icon name="camera" className="w-6 h-6 text-accent-dark" />
          </div>
          <h1 className="text-lg font-bold text-foreground mb-2">{text.gate.title}</h1>
          <p className="text-sm text-muted leading-relaxed mb-2">
            {text.gate.intro} {storageBackend === "supabase" ? text.gate.uploaded : text.gate.local}
          </p>
          <p className="text-xs text-muted leading-relaxed mb-6">
            {text.gate.note}
          </p>
          {errorMsg && <p className="text-sm text-critical bg-critical-soft border border-critical/40 rounded-xl px-4 py-3 mb-4">{errorMsg}</p>}
          <button
            onClick={requestAccess}
            disabled={stage === "requesting"}
            className={buttonClass({ size: "lg", block: true })}
          >
            <Icon name="camera" className="w-4 h-4" />
            {stage === "requesting" ? text.gate.requesting : text.gate.allow}
          </button>
        </Card>
      </div>
    );
  }

  const cameraBanner =
    camera === "ok" ? null : (
      <div role="alert" className="sticky top-0 z-40 border-b border-warning/40 bg-warning-soft px-4 py-3 text-sm font-medium text-warning">
        <div className="mx-auto flex max-w-[1040px] flex-wrap items-center gap-3">
          <Icon name="camera" className="h-4 w-4 shrink-0" />
          <p className="min-w-0 flex-1">
            {camera === "covered" ? text.gate.cameraCovered : text.gate.cameraOff}{" "}
            {storageBackend === "supabase" ? text.gate.turnBackHint : text.gate.turnBackHintLocal}
            {restoreFailed ? <span className="mt-1 block">{text.gate.restoreFailed}</span> : null}
          </p>
          <button type="button" onClick={restoreCamera} disabled={restoring} className={buttonClass({ size: "md", variant: "secondary" })}>
            <Icon name="camera" className="h-4 w-4" />
            {restoring ? text.gate.turningOn : text.gate.turnBackOn}
          </button>
        </div>
      </div>
    );

  return (
    <>
    {/* Hidden: only read for the covered-camera check, never shown or stored. */}
    <video ref={videoRef} muted playsInline autoPlay aria-hidden className="sr-only" />
    <AssessmentRunner
      sectionTimers={sectionTimers}
      startSectionAction={startSectionAction}
      followUpsEnabled={followUpsEnabled}
      followUps={followUps}
      requestFollowUpAction={requestFollowUpAction}
      logIntegrityAction={logIntegrityAction}
      integrityBanner={cameraBanner}
      onQuestionIndexChange={onQuestionIndexChange}
      caId={caId}
      title={title}
      description={description}
      deadlineMs={deadlineMs}
      totalQuestions={totalQuestions}
      sections={sections}
      submitAction={wrappedSubmitAction}
      saveDraftAction={saveDraftAction}
      serverNowMs={serverNowMs}
      serverDraft={serverDraft}
      watermarkLabel={watermarkLabel}
      contentLanguage={contentLanguage}
      lang={lang}
      text={text.exam}
    />
    </>
  );
}
