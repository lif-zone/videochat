declare module 'lif-wallet/domain_name.js' {
  export function domain_name_valid(name: string): boolean
}

declare module 'lif-wallet/login.js' {
  export interface LoginResult { address: string; message: string; signature: string }
  export function wallet_request(request: { method: string; params: object; wallet_url?: string }): void
  export function wallet_response(): { method?: string; result?: LoginResult; error?: string } | undefined
  export function login_verify(
    result: LoginResult,
    expected: { origin: string; name: string; key: string },
  ): { error?: string }
}
