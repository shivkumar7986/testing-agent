type SocketCallback = (event: string, payload: any) => void

class MockSocketBridge {
  private listeners = new Map<string, Set<SocketCallback>>()

  subscribe(room: string, callback: SocketCallback) {
    const listeners = this.listeners.get(room) ?? new Set<SocketCallback>()
    listeners.add(callback)
    this.listeners.set(room, listeners)

    return () => {
      listeners.delete(callback)
      if (listeners.size === 0) this.listeners.delete(room)
    }
  }

  stopRunSimulation(runId: string) {
    const callbacks = this.listeners.get(`run:${runId}`)
    callbacks?.forEach((callback) => callback('run.cancelled', { runId }))
  }
}

export const mockSocket = new MockSocketBridge()
