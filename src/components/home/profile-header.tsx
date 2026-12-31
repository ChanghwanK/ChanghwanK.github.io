import * as React from "react"
import SocialLinks from "./social-links"
import * as styles from "./profile-header.module.css"

interface ProfileHeaderProps {
  name: string
  tagline: string
  // siteMetadata.authorIntro. 항목 하나가 한 문단이다.
  intro: string[]
  githubUrl: string
  linkedInUrl: string
}

// 홈 상단 자기소개. 글 페이지의 머리(굵은 제목 + 얇은 부제)와 같은 모양으로 두고, 소셜 아이콘만 제목 오른쪽 끝에 둔다.
const ProfileHeader = ({
  name,
  tagline,
  intro,
  githubUrl,
  linkedInUrl,
}: ProfileHeaderProps) => (
  <header className={styles.profile}>
    <div className={styles.topRow}>
      <h1 className={styles.siteTitle}>{name}</h1>
      <div className={styles.socialLinks}>
        <SocialLinks githubUrl={githubUrl} linkedInUrl={linkedInUrl} />
      </div>
    </div>
    <p className={styles.tagline}>{tagline}</p>
    {intro.map((paragraph, i) => (
      <p key={i} className={styles.introText}>
        {paragraph}
      </p>
    ))}
  </header>
)

export default ProfileHeader
