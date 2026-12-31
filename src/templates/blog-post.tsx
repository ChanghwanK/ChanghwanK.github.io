import * as React from "react"
import { Link, graphql } from "gatsby"
import type { PageProps, HeadProps } from "gatsby"
import Layout from "../components/layout"
import Seo from "../components/seo"
import Comments from "../components/comments"
import SiteNav from "../components/site-nav"
import * as styles from "./blog-post.module.css"

interface BlogPostData {
  markdownRemark: {
    html: string
    fields: { slug: string; readingMinutes: number }
    frontmatter: {
      title: string
      date: string
      rawDate: string
      description: string | null
      thumbnail: { publicURL: string } | null
    }
    excerpt: string
    tableOfContents: string
  }
}

const BlogPostTemplate = ({ data }: PageProps<BlogPostData>) => {
  const post = data.markdownRemark
  const { title, description, date, rawDate } = post.frontmatter
  const { readingMinutes } = post.fields

  // 목차는 글의 구성을 미리 보여주는 용도라 ##와 ###까지 담고, ###는 한 단계 들여 쓴다.
  // 깊이를 바꾸려면 하단 GraphQL 쿼리의 tableOfContents(maxDepth)를 수정한다 (쿼리에는 상수 보간이 불가).
  const hasToc = (post.tableOfContents ?? "").trim().length > 0

  return (
    <Layout>
      <div className={styles.darkPage}>
        <article className={styles.article}>
          {/* 홈·/blog와 같은 상단 메뉴를 같은 자리에 둬서, 세 페이지를 오가도 메뉴가 움직이지 않는다. */}
          <SiteNav />
          <header className={styles.header}>
            <h1 className={styles.title}>{title}</h1>
            {description && <h2 className={styles.subtitle}>{description}</h2>}

            <div className={styles.meta}>
              <time className={styles.date} dateTime={rawDate}>
                {date}
              </time>
              <span aria-hidden="true">·</span>
              <span>{readingMinutes}분</span>
            </div>
          </header>

          {hasToc && (
            <nav
              className={styles.toc}
              aria-label="목차"
              dangerouslySetInnerHTML={{ __html: post.tableOfContents }}
            />
          )}

          <div
            className={styles.content}
            dangerouslySetInnerHTML={{ __html: post.html }}
          />

          <Comments key={post.fields.slug} term={post.fields.slug} />

          <footer className={styles.footer}>
            <Link to="/blog">← articles</Link>
          </footer>
        </article>
      </div>
    </Layout>
  )
}

export const Head = ({ data }: HeadProps<BlogPostData>) => {
  const post = data.markdownRemark
  const image = post.frontmatter.thumbnail?.publicURL
  const hasMath = post.html.includes('class="katex')
  return (
    <>
      {/* 파일은 gatsby-node.ts의 onPostBootstrap이 복사한다. */}
      {hasMath && <link rel="stylesheet" href="/katex/katex.min.css" />}
      <Seo
        title={post.frontmatter.title}
        description={post.frontmatter.description || post.excerpt}
        image={image}
        pathname={post.fields.slug}
        article={{ publishedTime: post.frontmatter.rawDate }}
      />
    </>
  )
}

export const query = graphql`
  query ($slug: String!) {
    markdownRemark(fields: { slug: { eq: $slug } }) {
      html
      fields {
        slug
        readingMinutes
      }
      frontmatter {
        title
        date(formatString: "YYYY년 MM월 DD일")
        rawDate: date
        description
        thumbnail {
          publicURL
        }
      }
      excerpt
      tableOfContents(maxDepth: 3)
    }
  }
`

export default BlogPostTemplate
