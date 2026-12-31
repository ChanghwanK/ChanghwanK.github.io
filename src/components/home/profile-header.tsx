import * as React from "react"
import SocialLinks from "./social-links"
import * as styles from "./profile-header.module.css"

interface ProfileHeaderProps {
  name: string
  // siteMetadata.authorIntro. 항목 하나가 한 문단이다.
  intro: string[]
  githubUrl: string
  linkedInUrl: string
}

// 홈 상단 자기소개. 이름과 소개 문단만 두고, 소셜 아이콘은 이름 오른쪽 끝에 둔다.
const ProfileHeader = ({
  name,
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
    {intro.map((paragraph, i) => (
      <p key={i} className={styles.introText}>
        {paragraph}
      </p>
    ))}
  </header>
)

export default ProfileHeader
