import type { MetadataRoute } from "next";

export default function sitemap(): MetadataRoute.Sitemap {
  // 개인 링크·투표별 정보·로그인 화면은 제출하지 않는다.
  return ["/", "/trust", "/trust/verification", "/privacy"].map((path) => ({
    url: `https://vote.bluerdot.net${path}`,
  }));
}
