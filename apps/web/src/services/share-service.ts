import { OPENREEL_CLOUD_URL } from "../config/api-endpoints";
import { shareBaseOrigin } from "./share-origin";

export interface ShareResult {
  shareId: string;
  shareUrl: string;
  expiresAt: number;
}

export interface ShareInfo {
  shareId: string;
  filename: string;
  size: number;
  expiresAt: number;
  expiresIn: number;
}

export interface ShareError {
  error: string;
}

export type UploadProgressCallback = (progress: number) => void;

export async function uploadForSharing(
  blob: Blob,
  filename: string,
  onProgress?: UploadProgressCallback,
): Promise<ShareResult> {
  if (!OPENREEL_CLOUD_URL) {
    return Promise.reject(new Error("未配置分享云服务（VITE_OPENREEL_CLOUD_URL）"));
  }

  const formData = new FormData();
  formData.append("file", blob, filename);

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();

    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable && onProgress) {
        const progress = (event.loaded / event.total) * 100;
        onProgress(progress);
      }
    });

    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const response = JSON.parse(xhr.responseText);
          resolve(response);
        } catch {
          reject(new Error("服务器响应无效"));
        }
      } else {
        try {
          const errorResponse = JSON.parse(xhr.responseText);
          reject(
            new Error(
              errorResponse.error || `上传失败，状态码 ${xhr.status}`,
            ),
          );
        } catch {
          reject(new Error(`上传失败，状态码 ${xhr.status}`));
        }
      }
    });

    xhr.addEventListener("error", () => {
      reject(new Error("上传时发生网络错误"));
    });

    xhr.addEventListener("abort", () => {
      reject(new Error("上传已取消"));
    });

    xhr.open("POST", `${OPENREEL_CLOUD_URL}/shares`);
    xhr.send(formData);
  });
}

export async function getShareInfo(shareId: string): Promise<ShareInfo | null> {
  if (!OPENREEL_CLOUD_URL) return null;
  try {
    const response = await fetch(`${OPENREEL_CLOUD_URL}/shares/${shareId}`);

    if (response.status === 404) {
      return null;
    }

    if (response.status === 410) {
      throw new Error("此分享链接已过期");
    }

    if (!response.ok) {
      throw new Error(`获取分享信息失败：${response.status}`);
    }

    return await response.json();
  } catch (error) {
    if (error instanceof Error) {
      throw error;
    }
    throw new Error("获取分享信息失败");
  }
}

export function getShareDownloadUrl(shareId: string): string {
  if (!OPENREEL_CLOUD_URL) return "";
  return `${OPENREEL_CLOUD_URL}/shares/${shareId}/download`;
}

export function getSharePageUrl(shareId: string): string {
  return `${shareBaseOrigin()}#/share/${shareId}`;
}

export function formatExpiresIn(expiresAt: number): string {
  const now = Date.now();
  const diff = expiresAt - now;

  if (diff <= 0) {
    return "Expired";
  }

  const hours = Math.floor(diff / (1000 * 60 * 60));
  const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));

  if (hours > 0) {
    return `剩余 ${hours} 小时 ${minutes} 分`;
  }

  return `剩余 ${minutes} 分钟`;
}

export function isShareExpired(expiresAt: number): boolean {
  return Date.now() > expiresAt;
}

export async function checkShareHealth(): Promise<boolean> {
  if (!OPENREEL_CLOUD_URL) return false;
  try {
    const response = await fetch(`${OPENREEL_CLOUD_URL}/health`);
    return response.ok;
  } catch {
    return false;
  }
}
