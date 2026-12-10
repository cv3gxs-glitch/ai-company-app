/** 選進來的圖先縮小再用：手機拍一張就 5MB，base64 後更大，直接送會把 WebView 壓垮。 */
export function readImageDataUrl(file: File, maxSide = 1024, quality = 0.85): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('這台裝置的瀏覽器不支援處理圖片'));
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => reject(new Error('這張圖讀不進來'));
      img.src = String(reader.result || '');
    };
    reader.onerror = () => reject(new Error('讀不到這張圖'));
    reader.readAsDataURL(file);
  });
}

/** 同一個檔案讀成純 base64（不含 data: 開頭），給原生外掛用。 */
export async function readImageBase64(file: File, maxSide = 768): Promise<string> {
  const dataUrl = await readImageDataUrl(file, maxSide);
  return dataUrl.slice(dataUrl.indexOf(',') + 1);
}

/** 圖片以外的檔案（PDF、文字、音訊、影片…）原樣讀成 data URL。 */
export function readFileDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('讀不到這個檔案'));
    reader.readAsDataURL(file);
  });
}

/** 檔案是不是圖片 */
export function isImageFile(file: File): boolean {
  return /^image\//.test(file.type) || /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(file.name);
}
