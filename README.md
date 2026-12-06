# rotide

**editor**를 거꾸로 쓴 이름. VS Code를 열기엔 무겁고 `cat`으로 보기엔 불편할 때, 코드와 마크다운을 Quick Look처럼 빠르게 훑어보는 가벼운 뷰어예요. 오타 정도는 바로 고칠 수 있어요.

## 여는 방법

| 어디서 | 어떻게 |
| --- | --- |
| 터미널 | `rotide .` · `rotide src/main.ts` |
| Finder | 파일·폴더 우클릭 → 다음으로 열기 → rotide |
| 아무 데서나 | 창으로 파일·폴더를 끌어다 놓기 |

파일을 열면 그 파일이 들어 있는 폴더가 왼쪽에 펼쳐져요. ↑↓로 옆 파일들을 바로바로 넘겨볼 수 있어요. 폴더를 열면 README가 있으면 그걸 먼저 보여줘요.

## 단축키

- `↑` `↓` 파일 넘겨보기, `←` `→` 폴더 접기/펼치기
- `⌘P` 파일 이름으로 찾기
- `⌘F` 파일 안에서 찾기
- `⌘E` 편집 모드, `⌘S` 저장
- `Esc` 닫기 (편집 중이면 편집 끝내기)
- `⇧⌘L` 테마 전환 (시스템 → 다크 → 라이트)
- `⌘B` 사이드바, `⌥Z` 줄 바꿈, `⌘+` `⌘-` `⌘0` 글자 크기
- `⌘O` 파일 열기, `⇧⌘O` 폴더 열기

다른 프로그램(에이전트, git 등)이 파일을 바꾸면 자동으로 다시 읽어요.

## 설치

```sh
./scripts/install.sh
```

`/Applications/rotide.app`을 설치하고 `~/.local/bin/rotide` 명령을 연결해요. Rust, Node가 필요해요.

## 개발

```sh
npm install
npm run tauri dev
```

Tauri 2 + CodeMirror 6 + marked. 마크다운 안의 HTML은 DOMPurify로 정화해요.
