import json
import os
import sys
import traceback

def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()

def main() -> None:
    model_size = os.environ.get("WHISPER_MODEL", "base")
    device = os.environ.get("WHISPER_DEVICE", "cpu")
    compute_type = os.environ.get("WHISPER_COMPUTE_TYPE", "int8")

    try:
        from faster_whisper import WhisperModel
        model = WhisperModel(model_size, device=device, compute_type=compute_type)
        emit({"type": "ready", "model": model_size, "device": device})
    except Exception as exc:
        emit({"type": "error", "message": f"Failed to load faster-whisper: {exc}"})
        sys.exit(1)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except json.JSONDecodeError as exc:
            emit({"type": "error", "message": f"Invalid JSON command: {exc}"})
            continue

        cmd_type = cmd.get("type")
        if cmd_type == "quit":
            break

        if cmd_type == "transcribe":
            req_id = cmd.get("id")
            audio_path = cmd.get("audio_path")
            if not audio_path or not os.path.exists(audio_path):
                emit({"type": "error", "id": req_id, "message": "Audio file not found"})
                continue
            try:
                segments, info = model.transcribe(
                    audio_path,
                    beam_size=2,
                    vad_filter=False,
                    no_speech_threshold=0.6,
                    condition_on_previous_text=False,
                )
                text = " ".join(seg.text.strip() for seg in segments if seg.text.strip()).strip()
                emit({
                    "type": "transcript",
                    "id": req_id,
                    "text": text,
                    "language": getattr(info, "language", None),
                })
            except Exception as exc:
                emit({
                    "type": "error",
                    "id": req_id,
                    "message": str(exc),
                    "trace": traceback.format_exc(),
                })
        else:
            emit({"type": "error", "message": f"Unknown command type: {cmd_type}"})

if __name__ == "__main__":
    main()
