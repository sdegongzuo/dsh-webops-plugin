export interface GatewayWindowChannel {
  pushState(state: unknown): void
}

let activeChannel: GatewayWindowChannel | undefined

export function setGatewayWindowChannel(channel: GatewayWindowChannel | undefined): void {
  activeChannel = channel
}

export function pushGatewayWindowState(state: unknown): void {
  activeChannel?.pushState(state)
}
