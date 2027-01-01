import { supabase } from './supabase';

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

async function fetchImageAsBase64(url: string, index: number): Promise<EncodedImage> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch image #${index + 1} (HTTP ${response.status})`);
  }

  const blob = await response.blob();
  const base64Image = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const base64data = reader.result as string;
      const commaIdx = base64data.indexOf(',');
      resolve(commaIdx >= 0 ? base64data.slice(commaIdx + 1) : base64data);
    };
    reader.onerror = () => reject(new Error(`Failed to encode image #${index + 1}`));
    reader.readAsDataURL(blob);
  });

  return {
    data: base64Image,
    mimeType: blob.type || 'image/jpeg',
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

    const response = await fetch('/api/ocr', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: payload,
    });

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
