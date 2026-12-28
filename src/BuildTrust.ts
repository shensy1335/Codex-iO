// Personal builds can bind one declared host to its public certificate.
// The normal distribution contains no addresses or certificates.
export type LocalTrust={host:string; certificateSha256:string; ca:string};
export const localTrust:LocalTrust|undefined=undefined;
