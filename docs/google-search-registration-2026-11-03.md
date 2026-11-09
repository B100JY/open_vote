# Google 검색 등록 준비

- 대상: `https://vote.bluerdot.net/` (모아이투표), 2026-11-03.
- 작업 브랜치: `fix/vote-receipt-guidance`, 시작 커밋 `b5f37ee`.
- 기존 미추적 `docs/browser-test-2026-10-22/participants.csv`는 수정하지 않았다.

## 준비한 설정

- Google Search Console의 URL 접두어 속성 추가 흐름에서 대상 주소를 입력하고 소유권 확인 단계에 진입했다. **소유권 인증·등록 완료 상태가 아니다.**
- 로그인된 계정에서 받은 `google3a0520e739065583.html`을 `public/`에 추가했다. 이 파일은 공개 게시를 위한 인증 자료이며, 확인 후에도 유지해야 한다.
- Next.js 16.4.3 로컬 문서를 확인하고 `robots.ts`, `sitemap.ts`를 추가했다.
- 사이트맵은 홈, 이용 안내, 검증용 자료 안내, 개인정보처리방침 4개 URL만 포함한다. 개인 투표 링크·선거별 URL·관리 화면은 제출하지 않는다.
- robots.txt에 관리·인증·투표·API 경로의 수집 제외와 사이트맵 위치를 적었다. robots.txt는 접근 통제나 검색 결과에서의 완전한 삭제를 보장하지 않는다.
- 기본 검색 설명과 Open Graph, metadataBase를 설정했다.

## 검증

- 운영 홈 HTTP 200, X-Robots-Tag 및 HTML noindex 없음 확인.
- 작업 전 운영 robots.txt와 sitemap.xml은 HTTP 404.
- `npm run lint`, `npm run build`(TypeScript 포함), `git diff --check` 통과.
- 빌드 출력의 robots.txt와 sitemap.xml 내용 확인, 다운로드한 Google 확인 파일과 공개 파일 내용 일치 확인.
- 커밋·푸시·배포·운영 DB 변경 없음.

## 승인 후 남은 작업

1. 사용자 배포 승인을 받은 뒤 `open_vote` 폴더에서 연결 대상 `bjy-space/open-vote`를 확인하고 배포한다.
2. 운영 확인 파일·robots.txt·sitemap.xml HTTP 200과 내용을 확인한다.
3. 열린 Search Console 소유권 확인 화면에서 확인을 완료한다.
4. 해당 속성의 Sitemaps에서 `https://vote.bluerdot.net/sitemap.xml`을 제출하고 홈페이지 URL 검사 → 색인 생성 요청을 진행한다.
5. Search Console의 실제 성공 상태를 확인해 이 기록에 추가한다. 요청 접수와 검색 노출 완료는 구분한다.

Google은 제출만으로 색인 생성이나 노출 시점을 보장하지 않는다.

## 운영 배포 결과

- 사용자 승인: “응 완료해줘”.
- `vercel project inspect --non-interactive --scope bjy-space`로 연결 대상 확인 후 `open_vote` 폴더에서 `npx vercel deploy --prod --yes --scope bjy-space` 실행.
- 배포 `dpl_C8Ynj9d4NfFsqqVKsTNEF9aL8wkq`, 상태 READY, 운영 도메인 연결 완료.
- 배포 주소: https://open-vote-ehzjnkyne-bjy-space.vercel.app
- 운영 홈·확인 파일·robots.txt·sitemap.xml·사이트맵의 안내 페이지 모두 HTTP 200 확인.
- 운영 확인 파일 내용과 사이트맵의 4개 URL 확인.
- Git 커밋·푸시는 하지 않았다. 운영 DB 쓰기 없음.

## Google 등록 결과

- HTML 파일 방식으로 “소유권이 확인됨” 확인.
- `https://vote.bluerdot.net/` 속성에 `sitemap.xml` 제출.
- 상세 화면에서 “사이트맵 처리 완료”, 발견된 페이지 **4개**, 마지막 읽은 날짜 2026-11-03 확인. 제출 직후 목록에는 일시적으로 “가져올 수 없음”이 표시됐지만 상세 화면에서 처리 완료로 갱신됐다.
- 홈페이지 URL 검사에서 사이트맵이 연결되고 “발견됨 - 현재 색인이 생성되지 않음” 상태 확인.
- 개별 색인 생성 요청은 실제 URL 테스트 후 Google의 “reCAPTCHA 서비스에 연결할 수 없습니다” 및 “색인 생성 요청을 제출하는 중에 문제가 발생했습니다” 오류로 실패했다. 페이지 새로고침 후 한 번 재시도했으나 동일 오류였다. **개별 요청 접수 완료나 검색 노출 완료로 보고하지 않는다.**
- 소유권 등록·사이트맵 정상 처리는 완료됐으며 Google의 수집/색인 처리를 기다리는 상태다. 개별 색인 요청은 추후 Search Console에서 재시도할 수 있다.
- 화면 증거: `C:/Users/BJY/.codex/visualizations/2026/11/03/01a1a0c3-09ca-7370-8dcf-423103b8b0b6/search-console-verified.png`, `search-console-sitemap-success.png`.
