export interface CompressionOptions {
  maxDimension: number;
  quality: number;
  skipBelowBytes?: number;
}

const DEFAULT_SKIP_BYTES = 350 * 1024; // 350 KB

function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Failed to decode image for compression'));
    };
    img.src = objectUrl;
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('Canvas compression produced an empty blob'));
          return;
        }
        resolve(blob);
      },
      mimeType,
      quality
    );
  });
}

export async function compressImageBlob(
  blob: Blob,
  options: CompressionOptions
): Promise<{ blob: Blob; wasCompressed: boolean }> {
  const { maxDimension, quality, skipBelowBytes = DEFAULT_SKIP_BYTES } = options;

  // Never touch non-images (e.g. PDFs, SVGs)
  if (!blob.type.startsWith('image/') || blob.type === 'image/svg+xml' || blob.type === 'image/gif') {
    return { blob, wasCompressed: false };
  }

  // Already small enough in an efficient format -> skip recompression
  if (blob.size <= skipBelowBytes && (blob.type === 'image/jpeg' || blob.type === 'image/webp')) {
    return { blob, wasCompressed: false };
  }

  try {
    const img = await loadImageFromBlob(blob);
    const origW = img.naturalWidth || img.width;
    const origH = img.naturalHeight || img.height;

    if (!origW || !origH) {
      return { blob, wasCompressed: false };
    }

    const scale = Math.min(1, maxDimension / Math.max(origW, origH));
    const targetW = Math.max(1, Math.round(origW * scale));
    const targetH = Math.max(1, Math.round(origH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { blob, wasCompressed: false };
    }

    // White background in case source PNG has transparency
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const compressed = await canvasToBlob(canvas, 'image/jpeg', quality);

    // Safety guard: never return a larger file than original
    if (compressed.size >= blob.size && scale === 1) {
      return { blob, wasCompressed: false };
    }

    return { blob: compressed, wasCompressed: true };
  } catch (err) {
    console.warn('[ImageCompression] Falling back to original image:', err);
    return { blob, wasCompressed: false };
  }
}

export async function compressImageFile(
  file: File,
  bucket: 'vehicles' | 'documents' | 'clients' | 'temp'
): Promise<{ file: File; ext: string }> {
  const isVehicle = bucket === 'vehicles';
  const options: CompressionOptions = isVehicle
    ? { maxDimension: 1400, quality: 0.80, skipBelowBytes: 300 * 1024 }
    : { maxDimension: 1800, quality: 0.85, skipBelowBytes: 350 * 1024 };

  const { blob, wasCompressed } = await compressImageBlob(file, options);
  if (!wasCompressed) {
    const origExt = file.name.split('.').pop()?.toLowerCase() || 'jpg';
    return { file, ext: origExt };
  }

  const savedPct = Math.round((1 - blob.size / file.size) * 100);
  console.log(
    `[ImageUpload] Compressed (${bucket}): ${Math.round(file.size / 1024)} KB -> ${Math.round(blob.size / 1024)} KB (-${savedPct}%)`
  );

  const baseName = file.name.replace(/\.[^.]+$/, '');
  const compressedFile = new File([blob], `${baseName}.jpg`, {
    type: 'image/jpeg',
    lastModified: Date.now(),
  });
  return { file: compressedFile, ext: 'jpg' };
}
