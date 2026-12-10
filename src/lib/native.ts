import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export interface DiagnoseResult {
  platform: string;
  osVersion: string;
  deviceModel: string;
  totalMemMb: number;
  availMemMb: number;
  cores: number;
  litertAvailable: boolean;
  litertVersion: string;
  message: string;
}

export interface ModelInfo {
  id: string;
  name: string;
  kind: string;
  bytes: number;
  hasSource: boolean;
  downloaded: boolean;
  downloadedBytes: number;
}

export interface DownloadProgress {
  id: string;
  percent: number;
  doneBytes: number;
  totalBytes: number;
}

export interface ClassifyResult {
  top: Array<{ label: string; score: number }>;
}

export interface LocalModelPlugin {
  echo(options: { text: string }): Promise<{ text: string; native: boolean }>;
  diagnose(): Promise<DiagnoseResult>;
  listModels(): Promise<{ models: ModelInfo[] }>;
  downloadModel(options: { id: string }): Promise<{ ok: boolean; bytes: number }>;
  deleteModel(options: { id: string }): Promise<{ ok: boolean }>;
  classifyImage(options: { imageBase64: string }): Promise<ClassifyResult>;
  removeBackground(options: { imageBase64: string }): Promise<{ imageBase64: string }>;
  addListener(
    eventName: 'modelProgress',
    listener: (data: DownloadProgress) => void,
  ): Promise<PluginListenerHandle>;
}

export const LocalModel = registerPlugin<LocalModelPlugin>('LocalModel');

export function isNative(): boolean {
  return Capacitor.isNativePlatform();
}

export async function nativeEcho(text: string): Promise<{ text: string; native: boolean }> {
  if (!isNative()) {
    return { text: '這裡是網頁環境，原生通道只有在手機 App 裡才有。', native: false };
  }
  return LocalModel.echo({ text });
}

export async function nativeDiagnose(): Promise<DiagnoseResult | null> {
  if (!isNative()) return null;
  try {
    return await LocalModel.diagnose();
  } catch {
    return null;
  }
}
