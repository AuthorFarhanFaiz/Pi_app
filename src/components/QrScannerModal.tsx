import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { Camera, QrCode, Upload, X } from 'lucide-react';

export function parsePiQrPayload(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return '';

  // 1. JSON-formatted payment request payload
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const candidate =
        obj.recipient_address ??
        obj.recipient ??
        obj.address ??
        obj.pi_app_wallet_public ??
        obj.pi_txid ??
        obj.txid ??
        obj.piPaymentId ??
        obj.pi_payment_id ??
        obj.paymentId ??
        obj.orderReference ??
        obj.order_reference;
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
      }
    } catch {
      // Ignore invalid JSON and try URI / plain string parsing
    }
  }

  // 2. URI schemes such as pi://pay?recipient=G..., web+pi://..., stellar:G...?memo=...
  try {
    const normalized = trimmed.replace(/^stellar:/i, 'https://stellar.invalid/');
    if (normalized.includes('://')) {
      const url = new URL(normalized);
      const paramKeys = [
        'recipient',
        'address',
        'to',
        'txid',
        'paymentId',
        'piPaymentId',
        'payment_id',
        'order',
        'orderReference',
      ];
      for (const key of paramKeys) {
        const val = url.searchParams.get(key);
        if (val && val.trim()) return val.trim();
      }
      const pathToken = url.pathname.replace(/^\/+/, '').trim();
      if (pathToken && pathToken !== 'pay') {
        return pathToken;
      }
    }
  } catch {
    // Fall through to raw token
  }

  return trimmed;
}

export function QrScannerModal({
  isOpen,
  onClose,
  onDetected,
}: {
  isOpen: boolean;
  onClose: () => void;
  onDetected: (searchValue: string, rawPayload: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);

  const [cameraStatus, setCameraStatus] = useState<'starting' | 'active' | 'unavailable'>('starting');
  const [cameraError, setCameraError] = useState('');
  const [manualPayload, setManualPayload] = useState('');

  const stopCamera = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
  };

  useEffect(() => {
    if (!isOpen) {
      stopCamera();
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);

    let cancelled = false;
    setCameraStatus('starting');
    setCameraError('');
    setManualPayload('');

    const startScanner = async () => {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        if (!cancelled) {
          setCameraStatus('unavailable');
          setCameraError('Camera access is not available in this browser context. Upload a QR code image or paste a code below.');
        }
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (cancelled) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
        setCameraStatus('active');

        const scanFrame = () => {
          if (cancelled) return;
          const video = videoRef.current;
          const canvas = canvasRef.current;
          if (video && canvas && video.readyState >= HTMLMediaElement.HAVE_ENOUGH_DATA) {
            const width = video.videoWidth;
            const height = video.videoHeight;
            if (width > 0 && height > 0) {
              canvas.width = width;
              canvas.height = height;
              const ctx = canvas.getContext('2d', { willReadFrequently: true });
              if (ctx) {
                ctx.drawImage(video, 0, 0, width, height);
                const imageData = ctx.getImageData(0, 0, width, height);
                const decoded = jsQR(imageData.data, imageData.width, imageData.height, {
                  inversionAttempts: 'dontInvert',
                });
                if (decoded && decoded.data) {
                  const parsed = parsePiQrPayload(decoded.data);
                  stopCamera();
                  onDetected(parsed, decoded.data);
                  return;
                }
              }
            }
          }
          rafRef.current = requestAnimationFrame(scanFrame);
        };

        rafRef.current = requestAnimationFrame(scanFrame);
      } catch (err) {
        if (!cancelled) {
          setCameraStatus('unavailable');
          const msg = err instanceof Error ? err.message : 'Camera permission denied';
          setCameraError(`Unable to start camera (${msg}). Upload a QR code image or paste a scanned code below.`);
        }
      }
    };

    void startScanner();

    return () => {
      cancelled = true;
      window.removeEventListener('keydown', onKeyDown);
      stopCamera();
    };
  }, [isOpen, onClose, onDetected]);

  if (!isOpen) return null;

  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setCameraError('');

    const imgUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const canvas = canvasRef.current || document.createElement('canvas');
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const decoded = jsQR(imageData.data, imageData.width, imageData.height);
        if (decoded && decoded.data) {
          URL.revokeObjectURL(imgUrl);
          stopCamera();
          onDetected(parsePiQrPayload(decoded.data), decoded.data);
          return;
        }
      }
      URL.revokeObjectURL(imgUrl);
      setCameraError('No readable QR code was detected in that image. Try a clearer image or paste the payload below.');
    };
    img.onerror = () => {
      URL.revokeObjectURL(imgUrl);
      setCameraError('Could not load the selected image file.');
    };
    img.src = imgUrl;
    e.target.value = '';
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parsePiQrPayload(manualPayload);
    if (!parsed) return;
    stopCamera();
    onDetected(parsed, manualPayload);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="qr-scanner-modal-title"
        className="w-full max-w-lg rounded-lg border border-white/15 bg-[#121620] p-6 shadow-2xl space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4 border-b border-white/10 pb-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-[#D4AF37]">
              <QrCode className="h-4 w-4 shrink-0" />
              <span className="font-mono text-[11px] uppercase tracking-wider">Pi QR Code Search</span>
            </div>
            <h2 id="qr-scanner-modal-title" className="font-display text-lg font-semibold text-[#F1F3F7]">
              Scan Pi Wallet or Payment Request QR
            </h2>
            <p className="text-xs text-[#9AA3B5]">
              Point your camera at a physical Pi wallet address or payment request QR code, or upload a QR image to filter transactions.
            </p>
          </div>
          <button
            type="button"
            aria-label="Close QR scanner"
            onClick={onClose}
            className="rounded-md p-1.5 text-[#9AA3B5] hover:bg-white/5 hover:text-[#F1F3F7] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="relative overflow-hidden rounded-md border border-white/10 bg-[#0B0D12]">
          <video
            ref={videoRef}
            playsInline
            muted
            className={`h-56 w-full object-cover ${cameraStatus === 'active' ? 'block' : 'hidden'}`}
          />
          {cameraStatus === 'active' && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <div className="h-36 w-36 rounded-md border-2 border-[#D4AF37]/80 shadow-[0_0_0_9999px_rgba(11,13,18,0.45)]" />
            </div>
          )}
          {cameraStatus !== 'active' && (
            <div className="flex h-44 flex-col items-center justify-center gap-2 px-6 text-center">
              <Camera className="h-7 w-7 text-[#7E8799]" />
              <div className="text-xs text-[#A3ACBE]">
                {cameraStatus === 'starting' ? 'Initializing camera scanner...' : 'Camera scanner offline'}
              </div>
            </div>
          )}
          <canvas ref={canvasRef} className="hidden" />
        </div>

        {cameraError && (
          <div className="rounded-md border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-200">
            {cameraError}
          </div>
        )}

        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between rounded-md border border-white/10 bg-[#0B0D12] p-3">
          <div className="text-xs text-[#A3ACBE]">Have a screenshot or QR image file?</div>
          <label className="inline-flex items-center justify-center gap-2 rounded-md border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-3.5 py-2 text-xs font-semibold text-[#D4AF37] hover:bg-[#D4AF37] hover:text-[#0B0D12] transition-colors whitespace-nowrap shrink-0 cursor-pointer">
            <Upload className="h-3.5 w-3.5 shrink-0" />
            <span>Upload QR Image</span>
            <input
              type="file"
              accept="image/*"
              onChange={handleImageUpload}
              className="sr-only"
            />
          </label>
        </div>

        <form onSubmit={handleManualSubmit} className="space-y-2">
          <label className="block text-[11px] font-medium text-[#9AA3B5]">
            Or paste a Pi URI / wallet address / payment request payload
          </label>
          <div className="flex gap-2">
            <input
              type="text"
              value={manualPayload}
              onChange={(e) => setManualPayload(e.target.value)}
              placeholder="pi://pay?recipient=GB7... or txid"
              className="flex-1 rounded-md border border-white/15 bg-[#0B0D12] px-3 py-2 font-mono text-xs text-[#F1F3F7] placeholder:text-[#7E8799] focus:border-[#D4AF37] focus:outline-none"
            />
            <button
              type="submit"
              disabled={!manualPayload.trim()}
              className="rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Apply Code
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
