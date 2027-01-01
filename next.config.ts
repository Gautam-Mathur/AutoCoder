/**
 * @file next.config.ts
 * @description Next.js application configuration defining allowed development origins
 * for local cross-origin dev server access.
 */

import type { NextConfig } from "next";

/**
 * Core Next.js configuration object permitting local loopback hostnames and ports
 * during development.
 */
const nextConfig: NextConfig = {
  // Allow requests from local dev server origins on both IPv4 loopback and localhost.
  allowedDevOrigins: ['127.0.0.1', 'localhost', '127.0.0.1:3000', 'localhost:3000'],
};

export default nextConfig;
