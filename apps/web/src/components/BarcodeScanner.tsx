import { useEffect, useRef, useState } from "react";

interface Detector {
  detect(source: HTMLVideoElement): Promise<{ rawValue: string }[]>;
}
declare global {
  interface Window {
    BarcodeDetector?: new (opts: { formats: string[] }) => Detector;
  }
}

/** Camera scanning via BarcodeDetector where the browser has it; manual entry otherwise. */
export function BarcodeScanner({ onCode }: { onCode: (code: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const onCodeRef = useRef(onCode);
  onCodeRef.current = onCode;
  const [manual, setManual] = useState("");
  const [status, setStatus] = useState<string>(window.BarcodeDetector ? "Starting camera…" : "Camera scanning isn't supported in this browser; type the digits.");

  useEffect(() => {
    if (!window.BarcodeDetector) return;
    let stream: MediaStream | null = null;
    let stop = false;
    const detector = new window.BarcodeDetector({ formats: ["ean_13", "ean_8", "upc_a", "upc_e"] });
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        if (!video.current) return;
        video.current.srcObject = stream;
        await video.current.play();
        setStatus("Point the camera at a barcode");
        while (!stop) {
          const codes = await detector.detect(video.current).catch(() => []);
          const code = codes.find((c) => /^\d{8,14}$/.test(c.rawValue));
          if (code) {
            onCodeRef.current(code.rawValue);
            return;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
      } catch {
        setStatus("No camera access; type the digits.");
      }
    })();
    return () => {
      stop = true;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return (
    <div className="scanner">
      {window.BarcodeDetector && <video ref={video} playsInline muted />}
      <small className="muted">{status}</small>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (manual.trim()) onCode(manual.trim());
        }}
      >
        <input className="grow" inputMode="numeric" pattern="\d{6,14}" placeholder="UPC / EAN digits" value={manual} onChange={(e) => setManual(e.target.value)} />
        <button>Look up</button>
      </form>
    </div>
  );
}
