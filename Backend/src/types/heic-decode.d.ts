declare module 'heic-decode' {
  interface Decoded { width: number; height: number; data: Uint8ClampedArray }
  interface Picture { width: number; height: number; decode(): Promise<Decoded> }
  const heicDecode: { all(i: { buffer: Uint8Array }): Promise<Picture[] & { dispose(): void }> };
  export default heicDecode;
}
