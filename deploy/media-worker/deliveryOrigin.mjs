// Only an operator-configured CloudFront host may receive an authorized S3 URL.
// Path, query, method and signed headers stay unchanged; S3 verifies the signature.
export function deliveryUrl(signedUrl, env) {
  const signed = new URL(signedUrl);
  if (!env.MEDIA_CDN_ORIGIN) return signed;
  const cdn = new URL(env.MEDIA_CDN_ORIGIN);
  if (cdn.protocol !== 'https:' || !/^d[a-z0-9]+\.cloudfront\.net$/.test(cdn.hostname) ||
      cdn.href !== cdn.origin+'/' || cdn.username || cdn.password || cdn.port) throw Error('Invalid media CDN origin');
  signed.hostname = cdn.hostname;
  return signed;
}
