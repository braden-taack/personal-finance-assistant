/** Opens Plaid's bank-login window (web only). Resolves with the one-time public token, or null if the user closed it. */
export declare function openPlaidLink(linkToken: string): Promise<{ publicToken: string; institution: string } | null>;
