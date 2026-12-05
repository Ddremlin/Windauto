import { useState } from 'react'
import { formatFormula } from '../formula'
import { deletePhotos, getPhoto } from '../photos'
import { useT } from '../settingsHooks'
import { canRecognize, isConnected, recognize } from '../sync'
import { PhotoStrip } from './Photos'

interface Props {
  ids: string[]
  text: string
  onPhotos: (ids: string[]) => void
  onText: (text: string) => void
}

/**
 * Фото формулы краски под полем «Формула»: снимок остаётся в заказе, а сервер (Claude) читает с него
 * компоненты, и поле заполняется строками «Q012 - 412.5 g». Без общей базы или Pro фото просто сохраняется.
 */
export default function FormulaPhotos({ ids, text, onPhotos, onText }: Props) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)

  const read = async (id: string) => {
    if (!canRecognize()) return setMessage({ ok: false, text: t(isConnected() ? 'formula.needPro' : 'formula.needServer') })
    setBusy(true)
    setMessage({ ok: true, text: t('scan.busy') })
    try {
      const blob = await getPhoto(id)
      if (!blob) throw new Error(t('scan.fail'))
      const r = await recognize('formula', blob)
      const next = formatFormula(r.lines)
      if (!next) return setMessage({ ok: false, text: t('formula.notFound') })
      if (text.trim() && text.trim() !== next && !confirm(t('formula.replace'))) return setMessage(null)
      onText(next)
      setMessage(r.confident ? { ok: true, text: t('formula.done', { n: next.split('\n').length }) } : { ok: false, text: t('scan.check') })
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message || t('scan.fail') })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="formula-photos wide">
      <span className="field-label">
        {t('formula.photos')} {ids.length ? `(${ids.length})` : ''}
      </span>
      <PhotoStrip
        ids={ids}
        onAdd={(added) => {
          onPhotos([...ids, ...added])
          read(added[added.length - 1])
        }}
        onDelete={(id) => {
          deletePhotos([id])
          onPhotos(ids.filter((p) => p !== id))
        }}
      />
      {ids.length > 0 && (
        <button type="button" className="link-btn no-print" disabled={busy} onClick={() => read(ids[ids.length - 1])}>
          {t('formula.readAgain')}
        </button>
      )}
      {message && <p className={'hint' + (message.ok ? '' : ' warn-text')}>{message.text}</p>}
    </div>
  )
}
