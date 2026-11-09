import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  // AWS Lightsail: CI에서 빌드 후 standalone 결과물만 배포한다.
  output: "standalone",
};

export default nextConfig;
