import * as React from "react"
import { Link, graphql, useStaticQuery } from "gatsby"
import * as styles from "./site-name.module.css"

interface SiteNameData {
  site: { siteMetadata: { title: string } }
}

interface SiteNameProps {
  // 글 페이지에서만 켠다. 전체 목록(/blog)에서는 자기 자신으로 가는 링크가 되기 때문이다.
  showArticlesLink?: boolean
}

// 홈이 아닌 페이지의 맨 위에 두는 줄. 왼쪽 블로그 이름은 홈으로, 오른쪽 링크는 전체 목록으로 간다.
// 홈에서는 이름이 페이지 제목이므로 쓰지 않는다.
const SiteName = ({ showArticlesLink = false }: SiteNameProps) => {
  const { site } = useStaticQuery<SiteNameData>(graphql`
    query {
      site {
        siteMetadata {
          title
        }
      }
    }
  `)

  return (
    <nav className={styles.bar} aria-label="사이트 이동">
      <Link to="/" className={styles.link}>
        {site.siteMetadata.title}
      </Link>
      {showArticlesLink && (
        <Link to="/blog" className={`${styles.link} ${styles.articlesLink}`}>
          all articles →
        </Link>
      )}
    </nav>
  )
}

export default SiteName
