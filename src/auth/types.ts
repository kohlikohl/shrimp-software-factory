export type ProviderId = 'github' | 'openai' | 'cloudflare';
export interface AuthStatus { provider: ProviderId; authenticated: boolean; detail?: string }
export interface AuthProvider { readonly id: ProviderId; authenticate(options?: { force?: boolean; webhookUrl?: string }): Promise<void>; validate(): Promise<boolean>; status(): Promise<AuthStatus>; logout(): Promise<void> }
