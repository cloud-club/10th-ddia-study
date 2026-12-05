# 실습 서버 SSH 접속 안내

가비아에 만든 DDIA k8s 실습 서버 3대(node1 · node2 · node3)에 접속하는 방법입니다.
가비아 계정은 필요 없습니다. **SSH 공개 키 하나만** 등록하면 됩니다.

- 서버는 비밀번호 로그인을 꺼 두었습니다. 키로만 들어옵니다.
- 키 등록과 서버 IP 전달은 sese2204가 합니다.
- 공개 키는 남에게 줘도 되는 키입니다. **개인 키(`.pub`이 없는 파일)는 절대 보내지 않습니다.**

## 1. 키가 있는지 확인하고, 없으면 만들기

```bash
ls ~/.ssh/id_ed25519.pub || ssh-keygen -t ed25519   # 물음에는 엔터만 눌러도 됨
```

## 2. 공개 키 등록: 둘 중 편한 방법 하나

### 방법 A. GitHub에 올리기

GitHub에 올린 공개 키는 `https://github.com/<아이디>.keys`로 누구나 볼 수 있습니다. sese2204가 서버에서 `ssh-import-id gh:<아이디>`로 그 키를 가져와 등록합니다.

1. 공개 키를 GitHub에 올립니다.

    ```bash
    gh ssh-key add ~/.ssh/id_ed25519.pub --title ddia-lab
    ```

    `gh`를 안 쓰면 GitHub → Settings → SSH and GPG keys → New SSH key에 `~/.ssh/id_ed25519.pub` 내용을 붙여 넣습니다([GitHub 문서](https://docs.github.com/ko/authentication/connecting-to-github-with-ssh/adding-a-new-ssh-key-to-your-github-account)).
2. 브라우저에서 `https://github.com/<내 아이디>.keys`를 열어 `ssh-`로 시작하는 줄이 보이는지 확인합니다.
3. sese2204에게 "GitHub에 키 올렸다"고 알립니다. 아이디는 `members/` 폴더 이름을 씁니다.

git을 SSH로 push하고 있다면 이미 올라가 있을 수 있습니다. 2번만 확인해 보세요.

### 방법 B. 공개 키를 DM으로 보내기

1. 공개 키를 출력합니다.

    ```bash
    cat ~/.ssh/id_ed25519.pub
    ```

2. 나온 한 줄(`ssh-ed25519 AAAA... 이메일`)을 그대로 sese2204에게 DM으로 보냅니다. 채널에 올리지 않습니다.

## 3. 접속 설정

sese2204에게서 node1 · node2의 공인 IP를 DM으로 받은 뒤, 노트북의 `~/.ssh/config`에 넣습니다.
node3은 공인 IP가 없어서 node1을 거쳐 들어갑니다.

```text
Host node1
    HostName <node1 공인 IP>
    User root
Host node2
    HostName <node2 공인 IP>
    User root
Host node3
    HostName 192.168.0.13
    User root
    ProxyJump node1
```

키 파일 이름이 `id_ed25519`가 아니면 각 `Host` 아래에 `IdentityFile ~/.ssh/<키 파일>`을 한 줄 더 넣습니다.

## 4. 접속 확인

```bash
ssh node1
ssh node2
ssh node3
```

세 대 모두 `root@node1:~#` 같은 프롬프트가 나오면 끝입니다. 다음은 [1차 핸드오프](01-k8s-cluster-handoff.md) 1단계부터 진행합니다.

## 안 될 때

| 증상 | 원인 | 할 일 |
|---|---|---|
| `Permission denied (publickey)` | 키가 아직 등록되지 않음, 다른 키로 접속함 | `ssh -v node1`에서 `Offering public key` 줄의 파일이 등록한 키인지 확인. 맞으면 sese2204에게 등록됐는지 물어보기 |
| `Please login as the user "ubuntu"` | 새로 만든 서버라 root 로그인 설정 전 | sese2204에게 알리기 |
| node3만 안 됨 | `ProxyJump node1` 누락, node1 접속이 안 됨 | `ssh node1`부터 되는지 확인 |
| `Connection timed out` | IP 오타, 서버가 종료됨 | IP 다시 확인, sese2204에게 서버 상태 묻기 |

## 하지 말 것

- 서버 공인 IP, 클러스터 join 명령, `admin.conf`, 개인 키를 채널 · 저장소 · 스크린샷에 올리지 않습니다.
- 서버 끄기 · 켜기 · 삭제 같은 가비아 콘솔 작업은 sese2204에게 요청합니다.

## sese2204가 하는 일: 키 등록

세 노드 모두에 등록합니다. node3은 node1을 거쳐 들어갑니다.

```bash
# 방법 A (GitHub): 아이디를 여러 개 한 번에 넣을 수 있음
for h in node1 node2 node3; do ssh $h 'ssh-import-id gh:<아이디>'; done

# 방법 B (DM): 받은 한 줄을 그대로
KEY='ssh-ed25519 AAAA... 이메일'
for h in node1 node2 node3; do ssh $h "echo '$KEY' >> /root/.ssh/authorized_keys"; done
```

빼야 할 때는 세 노드의 `/root/.ssh/authorized_keys`에서 그 사람의 줄을 지웁니다.

| 스터디원 | 등록 방법 | 상태 (2026-12-06) |
|---|---|---|
| kdyann | GitHub | 등록함 |
| dldusgh318 | GitHub | 등록함 |
| GoGangH | | 대기 |
| kungbi | | 대기 |
