import * as React from "react"
import { Link } from "gatsby"
import * as styles from "./post-list.module.css"

// 홈(최근 글)과 /blog(전체 글)가 같은 목록을 쓴다. 두 쿼리는 이 모양대로 필드를 가져온다.
export interface PostListNode {
  fields: { slug: string; readingMinutes: number }
  frontmatter: {
    title: string
    subtitle: string | null
    date: string
    rawDate: string
    status: string | null
  }
}

// 왼쪽에 제목과 부제를 쌓고 날짜는 오른쪽 끝에 둔다(좁은 화면에서는 세 줄로 쌓는다). 검색 결과용 description은 한두 문장이라 여기서는 쓰지 않고,
// 한 줄에 들어가는 짧은 subtitle을 따로 둔다. 부제가 없는 글은 그 줄을 비우지 않고 생략한다.
const PostListItem = ({ post }: { post: PostListNode }) => {
  const { title, subtitle, date, rawDate, status } = post.frontmatter
  const { slug, readingMinutes } = post.fields

  return (
    <li>
      <Link to={slug} className={styles.postLink}>
        <span className={styles.postTitle}>
          {title}
          {status === "writing" && (
            <span className={styles.statusBadge}>{status}</span>
          )}
        </span>
        {subtitle && <span className={styles.subtitle}>{subtitle}</span>}
        <span className={styles.meta}>
          <time dateTime={rawDate}>{date}</time> · {readingMinutes}분
        </span>
      </Link>
    </li>
  )
}

interface PostListProps {
  posts: PostListNode[]
}

const PostList = ({ posts }: PostListProps) => (
  <ul className={styles.postList}>
    {posts.length === 0 ? (
      <li className={styles.emptyState}>아직 공개된 포스트가 없습니다.</li>
    ) : (
      posts.map(post => <PostListItem key={post.fields.slug} post={post} />)
    )}
  </ul>
)

export default PostList
