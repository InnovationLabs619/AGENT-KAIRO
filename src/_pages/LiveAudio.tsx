import React, { useEffect, useRef, useState } from "react"
import { Mic, MicOff, MonitorSpeaker, Sparkles, Trash2, Loader2 } from "lucide-react"
import { useToast } from "../contexts/toast"

type AudioSource = "mic" | "system"

interface TranscriptEntry {
  id: string
  text: string
  source: AudioSource
  timestamp: string
}

interface AnswerEntry {
  id: string
  question: string
  answer: string
  timestamp: string
}

interface LiveAudioProps {
  setView: (view: "queue" | "solutions" | "debug" | "live-audio") => void
}

const cleanAnswerText = (text: string): string =>
  text
    .replace(/\*\*/g, "")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/^[-*_]{3,}\s*$/gm, "")
    .replace(/^\s*\|\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/gm, "")
    .replace(/`/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

const blobToBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onloadend = () => {
      const result = reader.result as string
      resolve(result.split(",")[1] || "")
    }
    reader.onerror = reject
    reader.readAsDataURL(blob)
  })

const LiveAudio: React.FC<LiveAudioProps> = () => {
  const { showToast } = useToast()
  const [source, setSource] = useState<AudioSource>("mic")
  const [isListening, setIsListening] = useState(false)
  const [autoAnswer, setAutoAnswer] = useState(true)
  const [whisperStatus, setWhisperStatus] = useState<string>("Idle (faster-whisper)")
  const [isTranscribing, setIsTranscribing] = useState(false)
  const [isAnswering, setIsAnswering] = useState(false)
  const [transcripts, setTranscripts] = useState<TranscriptEntry[]>([])
  const [answers, setAnswers] = useState<AnswerEntry[]>([])

  const streamRef = useRef<MediaStream | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const isListeningRef = useRef(false)
  const autoAnswerRef = useRef(true)
  const transcriptsRef = useRef<TranscriptEntry[]>([])
  const transcriptEndRef = useRef<HTMLDivElement>(null)
  const answersEndRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    autoAnswerRef.current = autoAnswer
  }, [autoAnswer])

  useEffect(() => {
    transcriptsRef.current = transcripts
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [transcripts])

  useEffect(() => {
    answersEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [answers])

  useEffect(() => {
    const cleanup = window.electronAPI.onLiveAudioStatus((status) => {
      if (status.message) setWhisperStatus(status.message)
      else setWhisperStatus(status.state)
    })
    return () => {
      cleanup()
      stopListening()
    }
  }, [])

  const generateAnswer = async (questionText: string) => {
    if (!questionText.trim()) return
    setIsAnswering(true)
    try {
      const context = transcriptsRef.current
        .slice(-6)
        .map((t) => `[${t.source === "mic" ? "Mic" : "System"}] ${t.text}`)
        .join("\n")

      const res = await window.electronAPI.generateLiveAnswer({
        question: questionText,
        context
      })
      if (!res.success || !res.answer) {
        showToast("Answer Error", res.error || "Failed to generate answer", "error")
        return
      }
      setAnswers((prev) => [
        ...prev,
        {
          id: `${Date.now()}-${Math.random()}`,
          question: questionText,
          answer: cleanAnswerText(res.answer!),
          timestamp: new Date().toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit"
          })
        }
      ])
    } catch (err: any) {
      showToast("Answer Error", err.message || "Unexpected error", "error")
    } finally {
      setIsAnswering(false)
    }
  }

  const recordNextChunk = (stream: MediaStream, activeSource: AudioSource) => {
    if (!isListeningRef.current) return
    const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus"
      : "audio/webm"

    const recorder = new MediaRecorder(stream, { mimeType })
    recorderRef.current = recorder
    const chunks: BlobPart[] = []

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        chunks.push(e.data)
      }
    }

    recorder.onstop = async () => {
      if (chunks.length > 0) {
        const blob = new Blob(chunks, { type: mimeType })
        if (blob.size > 2000) {
          setIsTranscribing(true)
          try {
            const base64Audio = await blobToBase64(blob)
            const res = await window.electronAPI.transcribeAudioChunk({
              base64Audio,
              mimeType
            })
            if (res.success && res.text && res.text.trim()) {
              const text = res.text.trim()
              const entry: TranscriptEntry = {
                id: `${Date.now()}-${Math.random()}`,
                text,
                source: activeSource,
                timestamp: new Date().toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit"
                })
              }
              setTranscripts((prev) => [...prev, entry])
              if (autoAnswerRef.current) {
                generateAnswer(text)
              }
            } else if (!res.success && res.error) {
              showToast("Transcription Error", res.error, "error")
            }
          } catch (err: any) {
            showToast("Transcription Error", err.message || "Failed to transcribe", "error")
          } finally {
            setIsTranscribing(false)
          }
        }
      }

      if (isListeningRef.current && stream.active) {
        recordNextChunk(stream, activeSource)
      }
    }

    recorder.start()
    setTimeout(() => {
      if (recorder.state === "recording") {
        recorder.stop()
      }
    }, 4500)
  }

  const startListening = async () => {
    try {
      setWhisperStatus("Starting faster-whisper...")
      const initRes = await window.electronAPI.startLiveAudio()
      if (!initRes.success) {
        showToast("Whisper Error", initRes.error || "Could not start faster-whisper", "error")
        setWhisperStatus("Error starting worker")
        return
      }

      let stream: MediaStream
      if (source === "mic") {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      } else {
        const displayStream = await navigator.mediaDevices.getDisplayMedia({
          audio: true,
          video: true
        })
        // Stop video tracks; we only need audio
        displayStream.getVideoTracks().forEach((t) => t.stop())
        if (displayStream.getAudioTracks().length === 0) {
          showToast(
            "No System Audio",
            "No audio track shared. Make sure to check 'Share audio' when picking the screen/tab.",
            "error"
          )
          return
        }
        stream = displayStream
      }

      streamRef.current = stream
      isListeningRef.current = true
      setIsListening(true)
      recordNextChunk(stream, source)
    } catch (err: any) {
      showToast("Audio Error", err.message || "Could not access audio device", "error")
      setWhisperStatus("Idle (faster-whisper)")
    }
  }

  const stopListening = () => {
    isListeningRef.current = false
    setIsListening(false)
    if (recorderRef.current && recorderRef.current.state === "recording") {
      recorderRef.current.stop()
    }
    recorderRef.current = null
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop())
      streamRef.current = null
    }
    window.electronAPI.stopLiveAudio().catch(() => {})
  }

  const handleAnswerNow = () => {
    const latest = transcriptsRef.current.slice(-3).map((t) => t.text).join(" ")
    if (!latest.trim()) {
      showToast("No Transcript", "Speak or wait for audio to be transcribed first.", "neutral")
      return
    }
    generateAnswer(latest)
  }

  const handleClear = () => {
    setTranscripts([])
    setAnswers([])
  }

  return (
    <div className="p-3 text-white space-y-3 bg-black/75 rounded-lg border border-white/10">
      {/* Controls bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-white/10">
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => setSource("mic")}
            disabled={isListening}
            className={`px-2.5 py-1 rounded text-xs flex items-center gap-1 transition ${
              source === "mic"
                ? "bg-blue-600 text-white"
                : "bg-white/10 text-white/70 hover:bg-white/20"
            } disabled:opacity-50`}
          >
            <Mic className="w-3.5 h-3.5" /> Mic
          </button>
          <button
            onClick={() => setSource("system")}
            disabled={isListening}
            className={`px-2.5 py-1 rounded text-xs flex items-center gap-1 transition ${
              source === "system"
                ? "bg-blue-600 text-white"
                : "bg-white/10 text-white/70 hover:bg-white/20"
            } disabled:opacity-50`}
          >
            <MonitorSpeaker className="w-3.5 h-3.5" /> System Audio
          </button>
        </div>

        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-white/80 cursor-pointer">
            <input
              type="checkbox"
              checked={autoAnswer}
              onChange={(e) => setAutoAnswer(e.target.checked)}
              className="rounded border-white/30"
            />
            Auto-answer
          </label>

          {!isListening ? (
            <button
              onClick={startListening}
              className="px-3 py-1 rounded text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white flex items-center gap-1"
            >
              <Mic className="w-3.5 h-3.5" /> Start Listening
            </button>
          ) : (
            <button
              onClick={stopListening}
              className="px-3 py-1 rounded text-xs font-medium bg-red-600 hover:bg-red-500 text-white flex items-center gap-1"
            >
              <MicOff className="w-3.5 h-3.5" /> Stop
            </button>
          )}

          <button
            onClick={handleAnswerNow}
            disabled={isAnswering || transcripts.length === 0}
            className="px-2.5 py-1 rounded text-xs bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white flex items-center gap-1"
          >
            {isAnswering ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" />
            )}
            Answer Now
          </button>

          <button
            onClick={handleClear}
            className="p-1.5 rounded text-xs bg-white/10 hover:bg-white/20 text-white/80"
            title="Clear transcript and answers"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Status line */}
      <div className="flex items-center justify-between text-[11px] text-white/60">
        <span>{whisperStatus}</span>
        <span className="flex items-center gap-2">
          {isTranscribing && (
            <span className="text-amber-300 flex items-center gap-1">
              <Loader2 className="w-3 h-3 animate-spin" /> Transcribing...
            </span>
          )}
          {isAnswering && (
            <span className="text-indigo-300 flex items-center gap-1">
              <Loader2 className="w-3 h-3 animate-spin" /> Generating answer...
            </span>
          )}
        </span>
      </div>

      {/* Split panes: Live Transcript & Live Answers */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="bg-black/50 border border-white/10 rounded p-2.5 max-h-72 overflow-y-auto space-y-2">
          <div className="text-[11px] uppercase tracking-wider text-white/50 font-semibold">
            Live Transcript
          </div>
          {transcripts.length === 0 ? (
            <p className="text-xs text-white/40 italic">
              Click &quot;Start Listening&quot; to begin transcribing with faster-whisper.
            </p>
          ) : (
            transcripts.map((t) => (
              <div key={t.id} className="text-xs bg-white/5 rounded p-2 space-y-0.5">
                <div className="flex items-center justify-between text-[10px] text-white/40">
                  <span>{t.source === "mic" ? "Mic" : "System"}</span>
                  <span>{t.timestamp}</span>
                </div>
                <p className="text-white/90 leading-relaxed">{t.text}</p>
              </div>
            ))
          )}
          <div ref={transcriptEndRef} />
        </div>

        <div className="bg-black/50 border border-white/10 rounded p-2.5 max-h-72 overflow-y-auto space-y-2">
          <div className="text-[11px] uppercase tracking-wider text-white/50 font-semibold">
            Live Answers
          </div>
          {answers.length === 0 ? (
            <p className="text-xs text-white/40 italic">
              AI answers will appear here automatically (or click &quot;Answer Now&quot;).
            </p>
          ) : (
            answers.map((a) => (
              <div
                key={a.id}
                className="text-xs bg-indigo-950/40 border border-indigo-500/20 rounded p-2 space-y-1"
              >
                <div className="flex items-center justify-between text-[10px] text-indigo-200/70">
                  <span className="truncate max-w-[75%]">{a.question}</span>
                  <span>{a.timestamp}</span>
                </div>
                <pre className="whitespace-pre-wrap font-sans text-white/90 leading-relaxed">
                  {a.answer}
                </pre>
              </div>
            ))
          )}
          <div ref={answersEndRef} />
        </div>
      </div>
    </div>
  )
}

export default LiveAudio
