import { supabase } from './supabase';
import { compressImageBlob } from '../utils/imageCompression';

export interface OCRResult {
  full_name?: string;
  cin?: string;
  birth_date?: string;
  address?: string;
  driver_license?: string;
  license_delivery_date?: string;
  license_expiry_date?: string;
  passport?: string;
  birth_place?: string;
  foreign_address?: string;
}

interface EncodedImage {
  data: string;
  mimeType: string;
}

const OCR_CLIENT_TIMEOUT_MS = 55_000;

async function fetchImageAsBase64(url: string, index: number): Promise<EncodedImage> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch image #${index + 1} (HTTP ${response.status})`);
  }

  const rawBlob = await response.blob();
  const { blob: optimizedBlob, wasCompressed } = await compressImageBlob(rawBlob, {
    maxDimension: 1600,
    quality: 0.85,
    skipBelowBytes: 250 * 1024,
  });

  if (wasCompressed) {
    console.log(
      `[OCR] Optimized image #${index + 1}: ${Math.round(rawBlob.size / 1024)} KB -> ${Math.round(optimizedBlob.size / 1024)} KB`
    );
  }

  const base64Image = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const base64data = reader.result as string;
      const commaIdx = base64data.indexOf(',');
      resolve(commaIdx >= 0 ? base64data.slice(commaIdx + 1) : base64data);
    };
    reader.onerror = () => reject(new Error(`Failed to encode image #${index + 1}`));
    reader.readAsDataURL(optimizedBlob);
  });

  return {
    data: base64Image,
    mimeType: optimizedBlob.type || 'image/jpeg',
  };
}

export const scanDocument = async (imageUrls: string[]): Promise<OCRResult> => {
  const startedAt = Date.now();
  try {
    console.log(`[OCR] Preparing ${imageUrls.length} image(s)...`);

    const { data: { session }, error: sessionError } = await supabase.auth.getSession();
    if (sessionError || !session?.access_token) {
      console.error('[OCR] Missing active Supabase session', {
        hasSession: Boolean(session),
        sessionError: sessionError?.message,
      });
      throw new Error('Active session required for AI OCR');
    }

    const images = await Promise.all(
      imageUrls.map((url, idx) => fetchImageAsBase64(url, idx))
    );

    const payload = JSON.stringify({ images });
    console.log(`[OCR] Sending ${images.length} image(s) (~${Math.round(payload.length / 1024)} KB) to /api/ocr...`);

    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), OCR_CLIENT_TIMEOUT_MS);

    let response: Response;
    try {
      response = await fetch('/api/ocr', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: payload,
        signal: controller.signal,
      });
    } catch (fetchErr: any) {
      if (fetchErr?.name === 'AbortError') {
        throw new Error(`OCR timeout after ${OCR_CLIENT_TIMEOUT_MS / 1000}s`);
      }
      throw fetchErr;
    } finally {
      window.clearTimeout(timeoutId);
    }

    const responseText = await response.text();
    let parsed: { data?: OCRResult; error?: string; code?: string; requestId?: string } = {};
    try {
      parsed = responseText ? JSON.parse(responseText) : {};
    } catch {
      console.error('[OCR] Non-JSON response from /api/ocr', {
        status: response.status,
        preview: responseText.slice(0, 200),
      });
    }

    if (!response.ok || !parsed.data) {
      console.error('[OCR] Server OCR request failed', {
        status: response.status,
        code: parsed.code || 'UNKNOWN_ERROR',
        requestId: parsed.requestId || null,
        error: parsed.error || `HTTP ${response.status}`,
        elapsedMs: Date.now() - startedAt,
      });
      throw new Error(
        `OCR failed (${parsed.code || response.status}${parsed.requestId ? ` / ${parsed.requestId}` : ''}): ${parsed.error || 'Unknown error'}`
      );
    }

    console.log('[OCR] Scan completed', {
      requestId: parsed.requestId || null,
      elapsedMs: Date.now() - startedAt,
    });

    return parsed.data;
  } catch (err) {
    console.error('[OCR] Error during scanDocument:', err);
    throw err;
  }
};
