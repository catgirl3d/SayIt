/** Audio captured after the microphone opens but before provider.start succeeds. */
export class PreStartAudioBuffer {
  private chunks: ArrayBuffer[] = []

  push(chunk: ArrayBuffer): void {
    this.chunks.push(chunk)
  }

  /** Hands every buffered chunk to the provider in arrival order and clears the buffer. */
  flush(send: (chunk: ArrayBuffer) => void): void {
    const chunks = this.chunks
    this.chunks = []
    for (const chunk of chunks) send(chunk)
  }

  discard(): void {
    this.chunks = []
  }

  get length(): number {
    return this.chunks.length
  }
}
