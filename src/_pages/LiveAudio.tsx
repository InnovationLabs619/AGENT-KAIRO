import React, { useEffect, useRef, useState } from "react"
import {
  Mic,
  MicOff,
  MonitorSpeaker,
  Sparkles,
  Trash2,
  Loader2,
  FileText,
  ChevronDown,
  ChevronUp,
  Monitor,
  Code2
} from "lucide-react"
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

const JD_STORAGE_KEY = "live_audio_job_description"
const RESUME_STORAGE_KEY = "live_audio_resume"

const cleanAnswerText = (text: string): string =>
  text
    .replace(/\*\*/g, "")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/^[-*_]{3,}\s*$/gm, "")
    .replace(/^\s*\|\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

const isCompleteQuestion = (rawText: string): boolean => {
  const text = rawText.trim()
  if (!text) return false
  const words = text.split(/\s+/).filter(Boolean)
  if (words.length < 4) return false

  // Explicit question mark at the end
  if (text.endsWith("?")) return true

  // Strong question/prompt phrasing with sufficient length and sentence-ending punctuation
  const questionStart =
    /^(what|how|why|when|where|which|who|can you|could you|would you|should|do you|did you|have you|are you|is there|explain|describe|tell me|walk me through|compare|difference|give me|write)/i
  if (questionStart.test(text) && words.length >= 6 && /[.?!]$/.test(text)) {
    return true
  }

  return false
}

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
  const [source, setSource] = useState<AudioSource>("system")
  const [isListening, setIsListening] = useState(false)
  const [autoAnswer, setAutoAnswer] = useState(true)
  const [whisperStatus, setWhisperStatus] = useState<string>("Idle (faster-whisper)")
  const [isTranscribing, setIsTranscribing] = useState(false)
  const [isAnswering, setIsAnswering] = useState(false)
  const [includeScreen, setIncludeScreen] = useState(false)
  const [codingMode, setCodingMode] = useState(false)
  const [pendingBuffer, setPendingBuffer] = useState<string>("")
  const [transcripts, setTranscripts] = useState<TranscriptEntry[]>([])
  const [answers, setAnswers] = useState<AnswerEntry[]>([])

  // JD & Resume context (persisted in localStorage)
  const [showContext, setShowContext] = useState(false)
  const [jobDescription, setJobDescription] = useState<string>(() => {
    try {
      return localStorage.getItem(JD_STORAGE_KEY) || ""
    } catch {
      return ""
    }
  })
  const [resume, setResume] = useState<string>(() => {
    try {
      return localStorage.getItem(RESUME_STORAGE_KEY) || ""
    } catch {
      return ""
    }
  })

  const streamRef = useRef<MediaStream | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const isListeningRef = useRef(false)
  const autoAnswerRef = useRef(true)
  const includeScreenRef = useRef(false)
  const codingModeRef = useRef(false)
  const pendingBufferRef = useRef<string>("")
  const pendingSourceRef = useRef<AudioSource>("system")
  const jdRef = useRef<string>(jobDescription)
  const resumeRef = useRef<string>(resume)
  const transcriptsRef = useRef<TranscriptEntry[]>([])
  const transcriptEndRef = useRef<HTMLDivElement>(null)
  const answersEndRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    autoAnswerRef.current = autoAnswer
  }, [autoAnswer])

  useEffect(() => {
    includeScreenRef.current = includeScreen
  }, [includeScreen])

  useEffect(() => {
    codingModeRef.current = codingMode
  }, [codingMode])

  useEffect(() => {
    jdRef.current = jobDescription
    try {
      localStorage.setItem(JD_STORAGE_KEY, jobDescription)
    } catch {
      // ignore storage errors
    }
  }, [jobDescription])

  useEffect(() => {
    resumeRef.current = resume
    try {
      localStorage.setItem(RESUME_STORAGE_KEY, resume)
    } catch {
      // ignore storage errors
    }
  }, [resume])

  useEffect(() => {
    transcriptsRef.current = transcripts
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [transcripts])

  useEffect(() => {
    answersEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [answers])

  useEffect(() => {
    const cleanupStatus = window.electronAPI.onLiveAudioStatus((status) => {
      if (status.message) setWhisperStatus(status.message)
      else setWhisperStatus(status.state)
    })
    const cleanupToggle = window.electronAPI.onToggleLiveAudio(() => {
      if (isListeningRef.current) {
        stopListening()
      } else {
        startListening()
      }
    })
    const cleanupAnswer = window.electronAPI.onTriggerLiveAnswer(() => {
      handleAnswerNow()
    })
    return () => {
      cleanupStatus()
      cleanupToggle()
      cleanupAnswer()
      stopListening()
    }
  }, [])

  const generateAnswer = async (questionText: string) => {
    if (!questionText.trim()) return
    setIsAnswering(true)
    try {
      const context = transcriptsRef.current
        .slice(-4)
        .map((t) => `[${t.source === "mic" ? "Mic" : "System"}] ${t.text}`)
        .join("\n")

      const res = await window.electronAPI.generateLiveAnswer({
        question: questionText,
        context,
        jobDescription: jdRef.current,
        resume: resumeRef.current,
        includeScreen: includeScreenRef.current,
        codingMode: codingModeRef.current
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

  const flushPendingBuffer = (activeSource: AudioSource, triggerAutoAnswer: boolean) => {
    const finalText = pendingBufferRef.current.trim()
    if (!finalText) return

    pendingBufferRef.current = ""
    setPendingBuffer("")

    const entry: TranscriptEntry = {
      id: `${Date.now()}-${Math.random()}`,
      text: finalText,
      source: activeSource,
      timestamp: new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      })
    }
    setTranscripts((prev) => [...prev, entry])

    if (triggerAutoAnswer && autoAnswerRef.current) {
      generateAnswer(finalText)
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
            if (res.success) {
              const chunkText = (res.text || "").trim()
              if (chunkText) {
                pendingSourceRef.current = activeSource
                const combined = pendingBufferRef.current
                  ? `${pendingBufferRef.current} ${chunkText}`
                  : chunkText
                pendingBufferRef.current = combined
                setPendingBuffer(combined)

                // Commit immediately when a complete question is detected
                if (isCompleteQuestion(combined)) {
                  flushPendingBuffer(activeSource, true)
                }
              } else if (pendingBufferRef.current.trim()) {
                // Silence/pause detected after speech — treat buffered text as complete
                const wordCount = pendingBufferRef.current.trim().split(/\s+/).length
                if (wordCount >= 4) {
                  flushPendingBuffer(pendingSourceRef.current, true)
                }
              }
            } else if (res.error) {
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
    if (pendingBufferRef.current.trim()) {
      const text = pendingBufferRef.current.trim()
      flushPendingBuffer(pendingSourceRef.current, false)
      generateAnswer(text)
      return
    }
    const latest = transcriptsRef.current.slice(-1)[0]?.text || ""
    if (!latest.trim()) {
      if (includeScreenRef.current) {
        generateAnswer("Read the question or problem visible on the screen and give a direct, clear answer.")
        return
      }
      showToast("No Question Yet", "Wait for a question to be transcribed or turn on Share Screen.", "neutral")
      return
    }
    generateAnswer(latest)
  }

  const handleClear = () => {
    pendingBufferRef.current = ""
    setPendingBuffer("")
    setTranscripts([])
    setAnswers([])
  }

  const hasContext = Boolean(jobDescription.trim() || resume.trim())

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

          <button
            onClick={() => setIncludeScreen((prev) => !prev)}
            className={`px-2.5 py-1 rounded text-xs flex items-center gap-1 transition ${
              includeScreen
                ? "bg-sky-600 text-white"
                : "bg-white/10 text-white/70 hover:bg-white/20"
            }`}
            title="Attach a live screenshot when answering questions"
          >
            <Monitor className="w-3.5 h-3.5" />
            {includeScreen ? "Screen On" : "Share Screen"}
          </button>

          <button
            onClick={() => setCodingMode((prev) => !prev)}
            className={`px-2.5 py-1 rounded text-xs flex items-center gap-1 transition ${
              codingMode
                ? "bg-amber-600 text-white"
                : "bg-white/10 text-white/70 hover:bg-white/20"
            }`}
            title="When ON, returns runnable code solutions. When OFF, returns explanation only."
          >
            <Code2 className="w-3.5 h-3.5" />
            {codingMode ? "Coding ON" : "Coding Round"}
          </button>

          <button
            onClick={() => setShowContext((prev) => !prev)}
            className={`px-2.5 py-1 rounded text-xs flex items-center gap-1 transition ${
              hasContext
                ? "bg-purple-600/80 text-white"
                : "bg-white/10 text-white/70 hover:bg-white/20"
            }`}
            title="Add Job Description and Resume context"
          >
            <FileText className="w-3.5 h-3.5" />
            JD & Resume
            {showContext ? (
              <ChevronUp className="w-3 h-3" />
            ) : (
              <ChevronDown className="w-3 h-3" />
            )}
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
            disabled={isAnswering || (transcripts.length === 0 && !pendingBuffer.trim() && !includeScreen)}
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

      {/* Collapsible JD & Resume Context Panel */}
      {showContext && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 p-2.5 bg-black/50 border border-purple-500/30 rounded">
          <div className="space-y-1">
            <label className="text-[11px] uppercase tracking-wider text-purple-300 font-semibold">
              Job Description (JD)
            </label>
            <textarea
              value={jobDescription}
              onChange={(e) => setJobDescription(e.target.value)}
              placeholder="Paste the job description here so answers align with the role..."
              rows={4}
              className="w-full rounded bg-black/60 border border-white/15 p-2 text-xs text-white placeholder-white/30 focus:outline-none focus:border-purple-400 resize-y"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] uppercase tracking-wider text-purple-300 font-semibold">
              Resume / Experience
            </label>
            <textarea
              value={resume}
              onChange={(e) => setResume(e.target.value)}
              placeholder="Paste your resume summary, skills, or projects here..."
              rows={4}
              className="w-full rounded bg-black/60 border border-white/15 p-2 text-xs text-white placeholder-white/30 focus:outline-none focus:border-purple-400 resize-y"
            />
          </div>
        </div>
      )}

      {/* Status line */}
      <div className="flex items-center justify-between text-[11px] text-white/60">
        <span>
          {whisperStatus}
          {codingMode ? " • Coding mode ON" : " • Explanation only"}
          {includeScreen ? " • Screen sharing ON" : ""}
          {hasContext ? " • JD/Resume loaded" : ""}
        </span>
        <span className="flex items-center gap-2">
          {isTranscribing && (
            <span className="text-amber-300 flex items-center gap-1">
              <Loader2 className="w-3 h-3 animate-spin" /> Listening...
            </span>
          )}
          {isAnswering && (
            <span className="text-indigo-300 flex items-center gap-1">
              <Loader2 className="w-3 h-3 animate-spin" /> Generating answer...
            </span>
          )}
        </span>
      </div>

      {/* Live buffering preview for the current incomplete question */}
      {pendingBuffer && (
        <div className="text-xs bg-amber-950/30 border border-amber-500/30 rounded px-2.5 py-1.5 text-amber-200/90">
          <span className="font-semibold text-amber-300">Buffering question: </span>
          {pendingBuffer}
        </div>
      )}

      {/* Split panes: Complete Questions & Live Answers */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="bg-black/50 border border-white/10 rounded p-2.5 max-h-72 overflow-y-auto space-y-2">
          <div className="text-[11px] uppercase tracking-wider text-white/50 font-semibold">
            Questions
          </div>
          {transcripts.length === 0 ? (
            <p className="text-xs text-white/40 italic">
              Complete questions will appear here once asked (after a &quot;?&quot; or brief pause).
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
              Answers will appear here automatically after each complete question.
            </p>
          ) : (
            answers.map((a) => (
              <div
                key={a.id}
                className="text-xs bg-indigo-950/40 border border-indigo-500/20 rounded p-2 space-y-1"
              >
                <div className="flex items-center justify-between text-[10px] text-indigo-200/70">
                  <span className="font-semibold uppercase tracking-wider">Answer</span>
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
