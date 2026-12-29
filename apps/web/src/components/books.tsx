import { fullTitle, secondLine, shortTitle, volumeLabel } from "@batvision/core/books";
import { Link } from "@tanstack/react-router";
import { BookOpen, Check, Eye, EyeOff, Lock, TriangleAlert } from "lucide-react";
import { motion } from "motion/react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { Schemas } from "../lib/api";
import { useSetRead } from "../lib/queries";
import { Img } from "./media";
import { cx, ProgressBar } from "./ui";

export type Book = Schemas["BookSummary"];

/** The cover with its marks; looks like a movie's poster. */
export function Cover({
  src,
  title,
  badge,
  progress = 0,
  className,
}: {
  src: string;
  title: string;
  badge?: ReactNode;
  progress?: number;
  className?: string;
}) {
  return (
    <div
      className={cx(
        "relative aspect-[2/3] overflow-hidden rounded-[var(--radius-card)] bg-surface-2 shadow-lg ring-1 ring-white/5",
        className,
      )}
    >
      <Img
        src={src}
        alt={title}
        className="size-full object-cover"
        fallback={
          <div className="flex flex-col items-center gap-2 px-3 text-center">
            <BookOpen className="size-7 text-faint" />
            <span className="line-clamp-4 text-sm font-medium text-muted">{title}</span>
          </div>
        }
      />
      {badge}
      {progress > 0 ? (
        <ProgressBar value={progress} className="absolute inset-x-2 bottom-2" />
      ) : null}
    </div>
  );
}

const HOVER =
  "transition-shadow duration-300 group-hover:shadow-2xl group-hover:shadow-black/60 group-hover:ring-accent/40 group-focus-visible:ring-2 group-focus-visible:ring-accent";

function CheckMark() {
  return (
    <span className="absolute right-2 top-2 flex size-6 items-center justify-center rounded-full bg-accent text-accent-ink shadow">
      <Check className="size-3.5" strokeWidth={3} />
    </span>
  );
}

function Appear({ index, children }: { index: number; children: ReactNode }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, delay: Math.min(index, 12) * 0.03, ease: [0.22, 1, 0.36, 1] }}
      className="relative"
    >
      {children}
    </motion.div>
  );
}

function Lift({ children }: { children: ReactNode }) {
  return (
    <motion.div
      whileHover={{ y: -6, scale: 1.03 }}
      transition={{ type: "spring", stiffness: 320, damping: 22 }}
    >
      {children}
    </motion.div>
  );
}

function Caption({ title, line }: { title: string; line?: string | null }) {
  return (
    <div className="mt-2.5 px-0.5">
      <p className="truncate text-sm font-medium text-fg/90 transition-colors group-hover:text-fg">
        {title}
      </p>
      {line ? <p className="truncate text-xs text-faint">{line}</p> : null}
    </div>
  );
}

/** A series or a lone book, on the books page. */
export function ShelfCard({ item, index = 0 }: { item: Schemas["ShelfItem"]; index?: number }) {
  const { t } = useTranslation();
  const series = item.kind === "series";
  const volume = volumeLabel(t, item.number);
  const title = volume ? `${item.title} · ${volume}` : item.title;
  return (
    <Appear index={index}>
      <Link
        to={series ? "/books/series/$id" : "/books/$id"}
        params={{ id: String(item.id) }}
        className="group block outline-none"
      >
        <Lift>
          <Cover
            src={item.cover_url}
            title={title}
            progress={item.progress}
            className={HOVER}
            badge={
              item.unread_count === 0 ? (
                <CheckMark />
              ) : series ? (
                <span className="absolute right-2 top-2 rounded-full bg-black/70 px-2 py-0.5 text-xs font-semibold backdrop-blur">
                  {item.unread_count}
                </span>
              ) : null
            }
          />
        </Lift>
        <Caption
          title={title}
          line={series ? t("books.count", { count: item.book_count }) : item.author}
        />
      </Link>
    </Appear>
  );
}

/** "Continue reading": opens the book itself. */
export function ReadingCard({ book, index = 0 }: { book: Book; index?: number }) {
  const { t } = useTranslation();
  const title = fullTitle(t, book);
  return (
    <Appear index={index}>
      <Link to="/read/$id" params={{ id: String(book.id) }} className="group block outline-none">
        <Lift>
          <Cover src={book.cover_url} title={title} progress={book.progress} className={HOVER} />
        </Lift>
        <Caption title={title} line={secondLine(t, book)} />
      </Link>
    </Appear>
  );
}

/** A volume on its series' page: opens it, or marks it (un)read. */
export function VolumeCard({ book, index = 0 }: { book: Book; index?: number }) {
  const { t } = useTranslation();
  const setRead = useSetRead();
  const title = shortTitle(t, book);
  const cover = (
    <Cover
      src={book.cover_url}
      title={title}
      progress={book.progress}
      className={cx(book.problem ? "opacity-40 grayscale" : HOVER)}
      badge={book.read ? <CheckMark /> : null}
    />
  );
  if (book.problem) {
    return (
      <Appear index={index}>
        <div title={t(`books.${book.problem}`)}>
          {cover}
          <Caption title={title} line={t(`books.${book.problem}`)} />
        </div>
      </Appear>
    );
  }
  const mark = t(book.read ? "books.markUnread" : "books.markRead");
  return (
    <Appear index={index}>
      <div className="group/volume relative">
        <Link to="/read/$id" params={{ id: String(book.id) }} className="group block outline-none">
          <Lift>{cover}</Lift>
          <Caption
            title={title}
            line={
              secondLine(t, book) ??
              (book.page_count ? t("books.pages", { count: book.page_count }) : null)
            }
          />
        </Link>
        <button
          type="button"
          aria-label={`${mark} : ${title}`}
          title={mark}
          disabled={setRead.isPending}
          onClick={() => setRead.mutate({ kind: "book", id: book.id, read: !book.read })}
          className="absolute left-2 top-2 flex size-8 cursor-pointer items-center justify-center rounded-full bg-black/70 text-fg opacity-0 backdrop-blur transition hover:text-accent focus-visible:opacity-100 group-hover/volume:opacity-100 pointer-coarse:opacity-100"
        >
          {book.read ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
        </button>
      </div>
    </Appear>
  );
}

/** Why a book can't be opened. */
export function ProblemNote({ problem }: { problem: Schemas["BookProblem"] }) {
  const { t } = useTranslation();
  const Icon = problem === "protected" ? Lock : TriangleAlert;
  return (
    <p className="flex items-center gap-2 text-sm text-danger">
      <Icon className="size-4 shrink-0" />
      {t(`books.${problem}`)}
    </p>
  );
}
