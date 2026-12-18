import { useEffect, useRef, useState } from 'react';

interface Detector {
  detect(source: HTMLVideoElement): Promise<{ rawValue: string }[]>;
}
declare global {
  interface Window {
    BarcodeDetector?: new (opts: { formats: string[] }) => Detector;
  }
}

/** Camera scanning with the BarcodeDetector API where available; manual entry otherwise. */
export function BarcodeInput({ onCode, onCancel }: { onCode: (gtin: string) => void; onCancel: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [manual, setManual] = useState('');
  const [status, setStatus] = useState<string>(window.BarcodeDetector ? 'Starting camera…' : 'Camera scanning is not supported in this browser; type the number below.');
  useEffect(() => {
    if (!window.BarcodeDetector) return;
    let stream: MediaStream | null = null;
    let stop = false;
    const det = new window.BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e'] });
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        if (!video.current) return;
        video.current.srcObject = stream;
        await video.current.play();
        setStatus('Point the camera at the barcode.');
        while (!stop) {
          const codes = await det.detect(video.current).catch(() => []);
          if (codes[0]?.rawValue) {
            onCode(codes[0].rawValue);
            return;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
      } catch {
        setStatus('Camera unavailable; type the number below.');
      }
    })();
    return () => {
      stop = true;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [onCode]);
  return (
    <div className="card flat" style={{ marginTop: 8 }}>
      {window.BarcodeDetector && <video ref={video} playsInline muted style={{ width: '100%', borderRadius: 8, background: '#000', maxHeight: 240 }} />}
      <p className="muted" style={{ marginTop: 6 }}>{status}</p>
      <form className="row" onSubmit={(e) => { e.preventDefault(); if (manual.trim()) onCode(manual.trim()); }}>
        <input className="grow" inputMode="numeric" placeholder="UPC / EAN" value={manual} onChange={(e) => setManual(e.target.value)} aria-label="Barcode number" />
        <button className="primary">Look up</button>
        <button type="button" onClick={onCancel}>Cancel</button>
      </form>
    </div>
  );
}
