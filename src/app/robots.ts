import type { MetadataRoute } from "next";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      // 검색 수집 대상은 서비스 소개·이용 안내로 한정한다.
      disallow: [
        "/admin", "/api/", "/auth/", "/contacts", "/credits",
        "/dashboard", "/settings", "/elections/", "/results",
        "/v/", "/vm/", "/vote", "/c", "/verify",
      ],
    },
    sitemap: "https://vote.bluerdot.net/sitemap.xml",
  };
}
