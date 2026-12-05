import { useState } from 'react'
import { countComponents, formulaLayers, placeLayers } from '../formula'
import { deletePhotos, getPhoto } from '../photos'
import { useT } from '../settingsHooks'
import { FORMULA_MAX_PHOTOS, canRecognize, isConnected, recognize } from '../sync'
import { PhotoStrip } from './Photos'

export type FormulaPatch = { paintFormula?: string; paintFormula2?: string; paintUndercoat?: string }

interface Props {
  ids: string[]
  // формулы слоёв в заказе: [база, слой 2]
  texts: [string, string]
  undercoat: string
  onPhotos: (ids: string[]) => void
  // прочитанное с фото: формулы слоёв и подложка (цвет грунта, если напечатан)
  onRead: (patch: FormulaPatch) => void
}

const FIELD = ['paintFormula', 'paintFormula2'] as const

/**
 * Фото формулы краски под полями слоёв: снимок остаётся в заказе, а сервер (Claude) читает с него компоненты
 * и определяет слой (база или второй — перламутр/эффект); формула попадает в поле своего слоя строками
 * «Q012 - 412.5 g», напечатанный цвет грунта — в «Подложку».
 * Новое фото читается само по себе (его слой — в своё поле, остальные поля не трогаются);
 * «Прочитать ещё раз» читает все фото вместе. Без общей базы или Pro фото просто сохраняется.
 */
export default function FormulaPhotos({ ids, texts, undercoat, onPhotos, onRead }: Props) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)

  const read = async (photoIds: string[]) => {
    if (!canRecognize()) return setMessage({ ok: false, text: t(isConnected() ? 'formula.needPro' : 'formula.needServer') })
    setBusy(true)
    setMessage({ ok: true, text: t('scan.busy') })
    try {
      const blobs = (await Promise.all(photoIds.slice(-FORMULA_MAX_PHOTOS).map(getPhoto))).filter((b): b is Blob => !!b)
      if (!blobs.length) throw new Error(t('scan.fail'))
      const r = await recognize('formula', blobs)
      const placed = placeLayers(formulaLayers(r), texts, (n) => t('formula.layer', { n }))
      const under = typeof r.undercoat === 'string' ? r.undercoat.trim() : ''
      const patch: FormulaPatch = {}
      const done: string[] = []
      placed.forEach((next, i) => {
        if (!next) return
        const cur = texts[i].trim()
        // уже заполненное поле заменяем только с согласия
        if (cur && cur !== next && !confirm(t('formula.replaceLayer', { l: t(i ? 'order.formula2' : 'order.formula1') }))) return
        patch[FIELD[i]] = next
        done.push(t('formula.doneLayer', { l: t('formula.layer', { n: i + 1 }), n: countComponents(next) }))
      })
      if (under && (done.length || !undercoat.trim())) patch.paintUndercoat = under
      if (Object.keys(patch).length) onRead(patch)
      if (!placed.some(Boolean)) return setMessage({ ok: false, text: t('formula.notFound') })
      if (!done.length) return setMessage(null)
      setMessage({ ok: !!r.confident, text: `${done.join('; ')} — ${t(r.confident ? 'formula.check' : 'scan.check')}` })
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
          read(added)
        }}
        onDelete={(id) => {
          deletePhotos([id])
          onPhotos(ids.filter((p) => p !== id))
        }}
      />
      {ids.length > 0 && (
        <button type="button" className="link-btn no-print" disabled={busy} onClick={() => read(ids)}>
          {t('formula.readAgain')}
        </button>
      )}
      {message && <p className={'hint' + (message.ok ? '' : ' warn-text')}>{message.text}</p>}
    </div>
  )
}
