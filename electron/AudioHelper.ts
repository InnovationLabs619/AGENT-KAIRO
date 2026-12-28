import { spawn, ChildProcessWithoutNullStreams } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import { desktopCapturer } from "electron"
import axios from "axios"
import { configHelper } from "./ConfigHelper"

type PendingRequest = {
  resolve: (text: string) => void
  reject: (err: Error) => void
}

export class AudioHelper {
  private worker: ChildProcessWithoutNullStreams | null = null
  private ready = false
  private readyPromise: Promise<void> | null = null
  private pending = new Map<string, PendingRequest>()
  private counter = 0
  private lastWorkingGeminiModel: string | null = null
  private cachedGeminiModels: string[] | null = null

  private getWorkerScriptPath(): string {
    const candidates = [
      path.join(process.cwd(), "electron", "whisper_worker.py"),
      path.join(__dirname, "..", "electron", "whisper_worker.py"),
      path.join(process.resourcesPath || "", "electron", "whisper_worker.py"),
      path.join(process.resourcesPath || "", "app.asar.unpacked", "electron", "whisper_worker.py")
    ]
    for (const candidate of candidates) {
      if (candidate && fs.existsSync(candidate)) return candidate
    }
    return candidates[0]
  }

  private async ensureFasterWhisperInstalled(
    onStatus?: (status: { state: string; message?: string }) => void
  ): Promise<void> {
    const checkInstalled = () =>
      new Promise<boolean>((resolve) => {
        const proc = spawn("python", ["-c", "import faster_whisper"], {
          stdio: "ignore"
        })
        proc.on("close", (code) => resolve(code === 0))
        proc.on("error", () => resolve(false))
      })

    if (await checkInstalled()) return

    onStatus?.({
      state: "loading",
      message: "Installing faster-whisper (first-time setup)..."
    })
    console.log("[AudioHelper] faster-whisper not found. Installing via pip...")

    await new Promise<void>((resolve, reject) => {
      const pip = spawn("python", ["-m", "pip", "install", "--quiet", "faster-whisper"], {
        stdio: ["ignore", "pipe", "pipe"]
      })
      let stderr = ""
      pip.stderr.on("data", (chunk) => {
        stderr += chunk.toString()
      })
      pip.on("close", (code) => {
        if (code === 0) {
          console.log("[AudioHelper] faster-whisper installed successfully")
          resolve()
        } else {
          reject(
            new Error(
              `Failed to auto-install faster-whisper (exit ${code}). Make sure Python is installed and on PATH. ${stderr.trim()}`
            )
          )
        }
      })
      pip.on("error", (err) => {
        reject(
          new Error(
            `Python not found. Please install Python 3.10+ to use Live Audio. (${err.message})`
          )
        )
      })
    })
  }

  public async startWorker(onStatus?: (status: { state: string; message?: string }) => void): Promise<void> {
    if (this.worker && this.ready) {
      onStatus?.({ state: "ready", message: "faster-whisper is ready" })
      return
    }
    if (this.readyPromise) {
      return this.readyPromise
    }

    await this.ensureFasterWhisperInstalled(onStatus)

    onStatus?.({ state: "loading", message: "Loading faster-whisper model..." })

    const scriptPath = this.getWorkerScriptPath()
    console.log("[AudioHelper] Starting faster-whisper worker:", scriptPath)
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`Whisper worker script not found at ${scriptPath}`)
    }

    this.readyPromise = new Promise<void>((resolve, reject) => {
      const child = spawn("python", [scriptPath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env }
      })
      this.worker = child

      const rl = readline.createInterface({ input: child.stdout })

      rl.on("line", (line) => {
        try {
          const msg = JSON.parse(line)
          if (msg.type === "ready") {
            this.ready = true
            onStatus?.({ state: "ready", message: `faster-whisper ready (${msg.model} on ${msg.device})` })
            resolve()
          } else if (msg.type === "transcript" && msg.id) {
            const req = this.pending.get(msg.id)
            if (req) {
              this.pending.delete(msg.id)
              req.resolve(msg.text || "")
            }
          } else if (msg.type === "error") {
            if (msg.id && this.pending.has(msg.id)) {
              const req = this.pending.get(msg.id)!
              this.pending.delete(msg.id)
              req.reject(new Error(msg.message || "Transcription error"))
            } else if (!this.ready) {
              onStatus?.({ state: "error", message: msg.message || "Whisper worker error" })
              reject(new Error(msg.message || "Whisper worker failed to start"))
            } else {
              onStatus?.({ state: "error", message: msg.message })
            }
          }
        } catch (err) {
          console.error("Failed to parse whisper worker output:", line, err)
        }
      })

      child.stderr.on("data", (chunk) => {
        console.warn("[whisper_worker stderr]:", chunk.toString())
      })

      child.on("close", (code) => {
        this.ready = false
        this.worker = null
        this.readyPromise = null
        for (const [, req] of this.pending) {
          req.reject(new Error(`Whisper worker exited with code ${code}`))
        }
        this.pending.clear()
        onStatus?.({ state: "stopped", message: "Whisper worker stopped" })
      })

      child.on("error", (err) => {
        this.ready = false
        this.worker = null
        this.readyPromise = null
        onStatus?.({ state: "error", message: err.message })
        reject(err)
      })
    })

    return this.readyPromise
  }

  public stopWorker(): void {
    if (this.worker) {
      try {
        this.worker.stdin.write(JSON.stringify({ type: "quit" }) + "\n")
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (this.worker) {
          this.worker.kill()
          this.worker = null
        }
      }, 500)
    }
    this.ready = false
    this.readyPromise = null
  }

  public async transcribeChunk(base64Audio: string, mimeType = "audio/webm"): Promise<string> {
    if (!this.worker || !this.ready) {
      await this.startWorker()
    }
    if (!this.worker) {
      throw new Error("Whisper worker is not running")
    }

    const ext = mimeType.includes("wav") ? "wav" : mimeType.includes("ogg") ? "ogg" : "webm"
    const tempFile = path.join(os.tmpdir(), `live_audio_${Date.now()}_${++this.counter}.${ext}`)
    const buffer = Buffer.from(base64Audio, "base64")
    await fs.promises.writeFile(tempFile, buffer)

    const id = String(this.counter)
    return new Promise<string>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (text) => {
          fs.promises.unlink(tempFile).catch(() => {})
          resolve(text)
        },
        reject: (err) => {
          fs.promises.unlink(tempFile).catch(() => {})
          reject(err)
        }
      })

      try {
        this.worker!.stdin.write(JSON.stringify({ type: "transcribe", id, audio_path: tempFile }) + "\n")
      } catch (err: any) {
        this.pending.delete(id)
        fs.promises.unlink(tempFile).catch(() => {})
        reject(err)
      }
    })
  }

  private async captureScreenBase64(): Promise<string | null> {
    try {
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: 1280, height: 720 }
      })
      if (!sources.length) return null
      const jpeg = sources[0].thumbnail.toJPEG(75)
      return jpeg.toString("base64")
    } catch (err) {
      console.warn("[AudioHelper] Screen capture failed:", err)
      return null
    }
  }

  public async generateLiveAnswer(
    question: string,
    context?: string,
    jobDescription?: string,
    resume?: string,
    includeScreen?: boolean,
    codingMode?: boolean
  ): Promise<string> {
    const config = configHelper.loadConfig()
    if (!config.apiKey) {
      throw new Error("API key not configured. Please add your API key in Settings.")
    }

    const screenBase64 = includeScreen ? await this.captureScreenBase64() : null
    if (screenBase64) {
      console.log("[AudioHelper] Attached live screen snapshot to answer request")
    }

    const systemPrompt = codingMode
      ? `You are a concise, real-time coding interview assistant. ` +
        `NEVER repeat, restate, echo, or paraphrase the question. Start immediately with the solution. ` +
        `Write a complete, accurate, bug-free, runnable solution in ${config.language || "python"} with clean indentation, followed by a brief 2-line approach summary and Time/Space complexity. Do NOT truncate the code. ` +
        `If a Resume and/or Job Description (JD) are provided, align the solution with the role requirements.`
      : `You are a concise, real-time interview assistant. ` +
        `NEVER repeat, restate, echo, or paraphrase the question. Start immediately with the explanation. ` +
        `Do NOT write any code. Give ONLY a clear explanation in 4 to 6 short bullet points using simple "- " bullets with no markdown clutter (no **, no ###, no | tables, no --- dividers, no backticks). ` +
        `If a Resume and/or Job Description (JD) are provided, tailor the explanation specifically to the candidate's experience and the role requirements.`

    const parts: string[] = []
    if (jobDescription?.trim()) {
      parts.push(`Job Description (JD):\n${jobDescription.trim()}`)
    }
    if (resume?.trim()) {
      parts.push(`Candidate Resume / Experience:\n${resume.trim()}`)
    }
    if (context?.trim()) {
      parts.push(`Recent context:\n${context.trim()}`)
    }
    parts.push(`Complete interview question:\n${question.trim()}`)
    const userPrompt = parts.join("\n\n")

    if (config.apiProvider === "openai") {
      const response = await axios.post(
        "https://api.openai.com/v1/chat/completions",
        {
          model: config.solutionModel || "gpt-4o-mini",
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt }
          ],
          temperature: 0.3,
          max_tokens: 800
        },
        {
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            "Content-Type": "application/json"
          }
        }
      )
      return response.data.choices?.[0]?.message?.content?.trim() || "No answer generated."
    }

    if (config.apiProvider === "anthropic") {
      const response = await axios.post(
        "https://api.anthropic.com/v1/messages",
        {
          model: config.solutionModel || "claude-3-5-sonnet-20241022",
          max_tokens: 800,
          system: systemPrompt,
          messages: [{ role: "user", content: userPrompt }]
        },
        {
          headers: {
            "x-api-key": config.apiKey,
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json"
          }
        }
      )
      return response.data.content?.[0]?.text?.trim() || "No answer generated."
    }

    // Default: Gemini (dynamically discover available models if configured model fails)
    const tryGeminiModel = async (modelName: string): Promise<string> => {
      const normalized = modelName.replace(/^models\//, "")
      const userParts: any[] = [{ text: `${systemPrompt}\n\n${userPrompt}` }]
      if (screenBase64) {
        userParts.push({
          inline_data: {
            mime_type: "image/jpeg",
            data: screenBase64
          }
        })
      }
      const response = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${normalized}:generateContent?key=${config.apiKey}`,
        {
          contents: [
            {
              role: "user",
              parts: userParts
            }
          ],
          generationConfig: {
            maxOutputTokens: codingMode ? 1200 : 500,
            temperature: 0.2
          }
        },
        { headers: { "Content-Type": "application/json" }, timeout: 15000 }
      )
      return (
        response.data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ||
        "No answer generated."
      )
    }

    const candidateModels: string[] = []
    if (this.lastWorkingGeminiModel) {
      candidateModels.push(this.lastWorkingGeminiModel)
    }
    if (config.solutionModel && config.solutionModel !== "gemini-2.0-flash") {
      if (!candidateModels.includes(config.solutionModel)) {
        candidateModels.push(config.solutionModel)
      }
    }
    if (this.cachedGeminiModels && this.cachedGeminiModels.length > 0) {
      for (const m of this.cachedGeminiModels) {
        if (!candidateModels.includes(m)) {
          candidateModels.push(m)
        }
      }
    } else {
      try {
        const listRes = await axios.get(
          `https://generativelanguage.googleapis.com/v1beta/models?key=${config.apiKey}`,
          { timeout: 8000 }
        )
        const available: string[] = (listRes.data.models || [])
          .filter((m: any) =>
            Array.isArray(m.supportedGenerationMethods) &&
            m.supportedGenerationMethods.includes("generateContent") &&
            typeof m.name === "string" &&
            m.name.includes("gemini")
          )
          .map((m: any) => m.name.replace(/^models\//, ""))
          .sort((a: string, b: string) => {
            // Prefer stable flash models over preview/omni/experimental models (free-tier friendly)
            const score = (name: string) => {
              let s = 0
              if (!name.includes("flash")) s += 10
              if (name.includes("omni") || name.includes("image") || name.includes("audio") || name.includes("tts")) s += 20
              if (name.includes("preview") || name.includes("exp")) s += 5
              return s
            }
            const diff = score(a) - score(b)
            if (diff !== 0) return diff
            return b.localeCompare(a)
          })
        this.cachedGeminiModels = available
        for (const m of available) {
          if (!candidateModels.includes(m)) {
            candidateModels.push(m)
          }
        }
      } catch (listErr: any) {
        console.warn("[AudioHelper] ListModels failed:", listErr.message)
        for (const fallback of ["gemini-2.5-flash", "gemini-2.5-pro"]) {
          if (!candidateModels.includes(fallback)) {
            candidateModels.push(fallback)
          }
        }
      }
    }

    let lastError = "No Gemini models available for generateContent"
    for (const model of candidateModels.slice(0, 12)) {
      try {
        const answer = await tryGeminiModel(model)
        this.lastWorkingGeminiModel = model
        return answer
      } catch (err: any) {
        const status = err.response?.status
        const apiMsg = err.response?.data?.error?.message || err.message
        lastError = `Gemini API error (${model}): ${apiMsg}`
        console.warn(`[AudioHelper] ${lastError}`)
        if (this.lastWorkingGeminiModel === model) {
          this.lastWorkingGeminiModel = null
        }
        // Try next model on 404 (not found), 429 (quota), 500/503 (overloaded/high demand), or unsupported errors
        if (
          status !== 404 &&
          status !== 429 &&
          status !== 500 &&
          status !== 503 &&
          !/not found|not supported|deprecated|no longer available|quota|exceeded|rate limit|high demand|overloaded|unavailable|try again later/i.test(
            apiMsg
          )
        ) {
          break
        }
      }
    }
    throw new Error(lastError)
  }
}

export const audioHelper = new AudioHelper()
