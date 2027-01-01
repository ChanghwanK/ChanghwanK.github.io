import * as React from "react"
import { Link, graphql } from "gatsby"
import type { PageProps, HeadProps } from "gatsby"
import Layout from "../components/layout"
import Seo from "../components/seo"
import Comments from "../components/comments"
import SiteName from "../components/site-name"
import * as styles from "./blog-post.module.css"

interface BlogPostData {
  markdownRemark: {
    html: string
    fields: { slug: string }
    frontmatter: {
      title: string
      subtitle: string | null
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
  const { title, subtitle, date, rawDate } = post.frontmatter

  // 목차는 글의 구성을 미리 보여주는 용도라 ##와 ###까지 담고, ###는 한 단계 들여 쓴다.
  // 깊이를 바꾸려면 하단 GraphQL 쿼리의 tableOfContents(maxDepth)를 수정한다 (쿼리에는 상수 보간이 불가).
  const hasToc = (post.tableOfContents ?? "").trim().length > 0

  return (
    <Layout>
      <div className={styles.darkPage}>
        <article className={styles.article}>
          <SiteName showArticlesLink />
          <header className={styles.header}>
            <h1 className={styles.title}>{title}</h1>
            {/* description은 검색 결과용이라 길다. 화면에는 글 목록과 같은 짧은 부제를 쓴다. */}
            <p className={styles.subtitle}>
              {subtitle && (
                <span className={styles.subtitleText}>{subtitle}</span>
              )}{" "}
              <time className={styles.date} dateTime={rawDate}>
                {date}
              </time>
            </p>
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
      }
      frontmatter {
        title
        subtitle
        date(formatString: "YYYY.MM.DD")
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
