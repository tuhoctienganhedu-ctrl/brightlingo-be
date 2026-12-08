import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import {
  ALLOWED_DOCUMENT_EXTS,
  isSafeRemoteHttpUrl,
  resolveDocumentExtension,
  resolveDownloadTarget,
} from '@/common/utils';

export interface MirrorDocumentResult {
  mirrored: boolean;
  url: string;
  isFolder?: boolean;
  isHtmlWarning?: boolean;
  isRestricted?: boolean;
  reason?: string;
}

const MAX_MIRROR_BYTES = 200 * 1024 * 1024; // 200MB

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private s3Client: S3Client | null = null;
  private readonly bucketName: string;
  private readonly publicUrl: string;
  private readonly isEnabled: boolean;

  constructor(private readonly configService: ConfigService) {
    this.isEnabled = this.configService.get<boolean>('storage.enabled', false);
    this.bucketName = this.configService.get<string>(
      'storage.bucketName',
      'engnest-media',
    );
    this.publicUrl = (
      this.configService.get<string>('storage.publicUrl', '') || ''
    ).replace(/\/+$/, '');

    const endpoint = this.configService.get<string>('storage.endpoint');
    const accessKeyId = this.configService.get<string>('storage.accessKeyId');
    const secretAccessKey = this.configService.get<string>(
      'storage.secretAccessKey',
    );

    if (this.isEnabled && endpoint && accessKeyId && secretAccessKey) {
      try {
        this.s3Client = new S3Client({
          region: 'auto',
          endpoint,
          credentials: {
            accessKeyId,
            secretAccessKey,
          },
        });
        this.logger.log(
          `Cloudflare R2 Storage ready (Bucket: ${this.bucketName}, Public CDN: ${this.publicUrl})`,
        );
      } catch (err: any) {
        this.logger.error(
          `Failed to initialize Cloudflare R2 S3 client: ${err.message}`,
        );
        this.s3Client = null;
      }
    } else {
      this.logger.warn(
        'Cloudflare R2 is disabled or missing credentials. Falling back to local disk storage.',
      );
    }
  }

  isR2Configured(): boolean {
    return Boolean(this.isEnabled && this.s3Client);
  }

  async uploadFile(
    buffer: Buffer,
    key: string,
    contentType: string,
    contentDisposition?: string,
  ): Promise<string> {
    if (!this.s3Client) {
      throw new Error('Cloudflare R2 is not configured or disabled');
    }

    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: key,
      Body: buffer,
      ContentType: contentType,
      ...(contentDisposition ? { ContentDisposition: contentDisposition } : {}),
    });

    await this.s3Client.send(command);
    return `${this.publicUrl}/${key}`;
  }

  async deleteFile(key: string): Promise<void> {
    if (!this.s3Client) return;

    try {
      const command = new DeleteObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      });
      await this.s3Client.send(command);
      this.logger.log(`Deleted object from R2: ${key}`);
    } catch (err: any) {
      this.logger.error(
        `Failed to delete object from R2 (${key}): ${err.message}`,
      );
    }
  }

  getR2PublicUrl(): string {
    return this.publicUrl;
  }

  /**
   * Kiểm tra URL đã nằm trên Cloudflare R2 hay đường dẫn nội bộ chưa.
   */
  isAlreadyHostedOnR2(url?: string | null): boolean {
    const clean = (url || '').trim();
    if (!clean) return false;
    if (clean.startsWith('/uploads/')) return true;
    if (this.publicUrl && clean.startsWith(this.publicUrl)) return true;
    return /\.r2\.dev\//i.test(clean);
  }

  /**
   * Tự động tải file tài liệu (Google Drive file đơn hoặc link PDF/ZIP ngoài) lên Cloudflare R2.
   * Link thư mục Google Drive không tự kéo được không có API Key sẽ trả isFolder=true để giữ nguyên hoặc cảnh báo.
   */
  async mirrorDocumentUrlToR2(rawUrl: string): Promise<MirrorDocumentResult> {
    const trimmed = (rawUrl || '').trim();
    if (!trimmed) {
      return { mirrored: false, url: '' };
    }
    if (this.isAlreadyHostedOnR2(trimmed)) {
      return { mirrored: false, url: trimmed };
    }
    if (!this.isR2Configured()) {
      return {
        mirrored: false,
        url: trimmed,
        reason: 'Cloudflare R2 chưa được cấu hình trên môi trường này.',
      };
    }

    const target = resolveDownloadTarget(trimmed);
    if (target.kind === 'redirect') {
      const folderRestricted = await this.checkIfGoogleDriveFolderRestricted(target.url);
      if (folderRestricted) {
        return {
          mirrored: false,
          isFolder: true,
          isRestricted: true,
          url: trimmed,
          reason:
            '⚠️ Cảnh báo: Thư mục Google Drive này đang bị khóa quyền xem ("Bị hạn chế"). Khách thanh toán xong sẽ KHÔNG mở/tải được! Vui lòng bật "Bất kỳ ai có đường liên kết – Người xem" hoặc dùng nút tải lên Cloudflare R2.',
        };
      }
      return {
        mirrored: false,
        isFolder: true,
        url: trimmed,
        reason:
          '⚠️ Link này sau khi khách thanh toán xong chỉ mở trang thư mục Google Drive để xem từng file, KHÔNG tự tải cả thư mục về máy ngay được. Nên dùng nút "Chọn cả thư mục (tự nén & đẩy Cloudflare R2)" nếu muốn khách tải trọn bộ về máy.',
      };
    }
    if (target.kind === 'local') {
      return { mirrored: false, url: trimmed };
    }

    let currentUrl = target.fetchUrl;
    let upstreamRes: globalThis.Response | null = null;

    try {
      for (let hop = 0; hop <= 5; hop++) {
        if (!isSafeRemoteHttpUrl(currentUrl)) {
          return {
            mirrored: false,
            url: trimmed,
            reason: '⚠️ Cảnh báo: Đường dẫn này không hợp lệ hoặc thuộc mạng nội bộ, khách thanh toán xong sẽ KHÔNG tải được.',
          };
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 45000);
        let candidate: globalThis.Response;
        try {
          candidate = await fetch(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }

        if (candidate.status >= 300 && candidate.status < 400) {
          const location = candidate.headers.get('location');
          await candidate.body?.cancel();
          if (!location) break;
          currentUrl = new URL(location, currentUrl).toString();
          if (currentUrl.includes('accounts.google.com')) {
            return {
              mirrored: false,
              isRestricted: true,
              url: trimmed,
              reason:
                '⚠️ Cảnh báo: Link này sau khi khách thanh toán xong sẽ KHÔNG tải được vì Google Drive đang khóa quyền xem/tải ("Bị hạn chế"). Vui lòng bật "Bất kỳ ai có đường liên kết – Người xem" hoặc tải file trực tiếp từ máy tính lên Cloudflare R2!',
            };
          }
          continue;
        }
        upstreamRes = candidate;
        break;
      }
    } catch (err: any) {
      this.logger.warn(`Mirror document fetch failed (${trimmed}): ${err?.message || err}`);
      return {
        mirrored: false,
        url: trimmed,
        reason:
          '⚠️ Cảnh báo: Link này sau khi khách thanh toán xong có thể KHÔNG tải được (không truy cập được tệp từ đường dẫn này). Vui lòng kiểm tra lại link hoặc tải tệp từ máy tính lên Cloudflare R2.',
      };
    }

    if (!upstreamRes || !upstreamRes.ok || !upstreamRes.body) {
      const status = upstreamRes?.status;
      await upstreamRes?.body?.cancel();
      if (status === 401 || status === 403) {
        return {
          mirrored: false,
          isRestricted: true,
          url: trimmed,
          reason:
            `⚠️ Cảnh báo: Link này sau khi khách thanh toán xong sẽ KHÔNG tải được vì nguồn đang chặn quyền truy cập (HTTP ${status}). Hãy mở quyền công khai ("Bất kỳ ai có đường liên kết – Người xem") hoặc tải tệp từ máy tính lên Cloudflare R2.`,
        };
      }
      return {
        mirrored: false,
        url: trimmed,
        reason: `⚠️ Cảnh báo: Link này sau khi khách thanh toán xong sẽ KHÔNG tải được (HTTP ${status || 'lỗi'}). Vui lòng kiểm tra lại link hoặc tải tệp từ máy tính lên Cloudflare R2.`,
      };
    }

    const contentType = upstreamRes.headers.get('content-type') || 'application/octet-stream';
    if (contentType.toLowerCase().includes('text/html')) {
      const finalUrl = upstreamRes.url || currentUrl;
      await upstreamRes.body.cancel();
      if (finalUrl.includes('accounts.google.com')) {
        return {
          mirrored: false,
          isRestricted: true,
          url: trimmed,
          reason:
            '⚠️ Cảnh báo: Link này sau khi khách thanh toán xong sẽ KHÔNG tải được vì Google Drive đang khóa quyền xem/tải ("Bị hạn chế"). Vui lòng bật "Bất kỳ ai có đường liên kết – Người xem" hoặc tải file từ máy tính lên Cloudflare R2!',
        };
      }
      return {
        mirrored: false,
        isHtmlWarning: true,
        url: trimmed,
        reason:
          '⚠️ Cảnh báo: Link này sau khi khách thanh toán xong sẽ KHÔNG tải thẳng về máy ngay được vì Google Drive không cho tải trực tiếp (tệp >100MB có trang cảnh báo hoặc là trang web). Khuyên dùng nút tải PDF/ZIP từ máy tính lên Cloudflare R2 để khách tải thẳng về máy.',
      };
    }

    const declaredLength = Number(upstreamRes.headers.get('content-length') || 0);
    if (declaredLength > MAX_MIRROR_BYTES) {
      await upstreamRes.body.cancel();
      return {
        mirrored: false,
        url: trimmed,
        reason: 'Tệp vượt quá giới hạn 200MB để đồng bộ tự động qua máy chủ.',
      };
    }

    const detectedExt = resolveDocumentExtension(
      currentUrl,
      contentType,
      upstreamRes.headers.get('content-disposition'),
    );
    if (!detectedExt || !ALLOWED_DOCUMENT_EXTS.has(detectedExt)) {
      await upstreamRes.body.cancel();
      return {
        mirrored: false,
        url: trimmed,
        reason: `Định dạng tệp (${detectedExt || contentType}) chưa được hỗ trợ tự đẩy lên R2.`,
      };
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      const reader = upstreamRes.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > MAX_MIRROR_BYTES) {
            await reader.cancel();
            return {
              mirrored: false,
              url: trimmed,
              reason: 'Tệp vượt quá giới hạn 200MB để đồng bộ tự động qua máy chủ.',
            };
          }
          chunks.push(Buffer.from(value));
        }
      }
    } catch (err: any) {
      this.logger.warn(`Mirror document stream failed (${trimmed}): ${err?.message || err}`);
      return {
        mirrored: false,
        url: trimmed,
        reason: 'Quá trình đọc file nguồn sang R2 bị gián đoạn.',
      };
    }

    const buffer = Buffer.concat(chunks, totalBytes);
    const r2Key = `documents/doc-${Date.now()}-${randomBytes(8).toString('hex')}${detectedExt}`;
    const r2Url = await this.uploadFile(
      buffer,
      r2Key,
      contentType.split(';')[0].trim() || 'application/octet-stream',
      'attachment',
    );
    this.logger.log(`Mirrored external document to R2: ${r2Key} (${totalBytes} bytes)`);
    return {
      mirrored: true,
      url: r2Url,
    };
  }

  private async checkIfGoogleDriveFolderRestricted(folderUrl: string): Promise<boolean> {
    if (!isSafeRemoteHttpUrl(folderUrl)) return false;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      let res: globalThis.Response;
      try {
        res = await fetch(folderUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      const location = res.headers.get('location') || '';
      await res.body?.cancel();
      if (res.status === 401 || res.status === 403) return true;
      if (res.status >= 300 && res.status < 400 && location.includes('accounts.google.com')) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }
}
