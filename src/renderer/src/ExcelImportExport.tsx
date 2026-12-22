
import { useState } from 'react'
import {
  FileSpreadsheet,
  Upload,
  Download,
  AlertTriangle,
  CheckCircle2,
  Loader2
} from 'lucide-react'

interface ExcelImportExportProps {
  onImported: () => void
}

interface ImportPreview {
  canceled: boolean
  year?: number
  month?: number
  days?: number
  incomeCount?: number
  expenseCount?: number
  duplicateDays?: number
  warningCount?: number
  warnings?: string[]
}

interface ImportResult {
  success: boolean
  importedDays: number
  importedIncome: number
  importedExpenses: number
  skippedDays: number
}

function ExcelImportExport({
  onImported
}: ExcelImportExportProps): React.JSX.Element {
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [result, setResult] = useState<ImportResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [exportYear, setExportYear] = useState(2019)
const [exportMonth, setExportMonth] = useState(1)
const [exportLoading, setExportLoading] = useState(false)
const [exportMessage, setExportMessage] = useState('')

  const handlePreview = async (): Promise<void> => {
    setLoading(true)
    setError('')
    setPreview(null)
    setResult(null)

    try {
      const response = await window.api.previewExcelImport()

      if (!response.canceled) {
        setPreview(response)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to read Excel file.')
    } finally {
      setLoading(false)
    }
  }

  const handleImport = async (): Promise<void> => {
    setLoading(true)
    setError('')

    try {
      const response = await window.api.confirmExcelImport()
      setResult(response)
      setPreview(null)
      onImported()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Excel import failed.')
    } finally {
      setLoading(false)
    }
  }

    const handleExport = async (): Promise<void> => {
    setExportLoading(true)
    setExportMessage('')
    setError('')

    try {
      const response = await window.api.exportExcel(
        exportYear,
        exportMonth
      )

      if (response.canceled) {
        setExportMessage('Export canceled.')
      } else if (response.success) {
        setExportMessage(
          `Excel file exported successfully: ${response.fileName}`
        )
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Excel export failed.')
    } finally {
      setExportLoading(false)
    }
  }

  return (
    <div className="excel-import-page">
      <div className="page-header">
        <div>
          <h1>Excel Import / Export</h1>
          <p>Import your existing Excel accounting records into the system.</p>
        </div>
      </div>

      <div className="excel-import-card">
        <div className="excel-import-icon">
          <FileSpreadsheet size={38} />
        </div>

        <h2>Import Excel Workbook</h2>
        <p>
          Select your Brother Hood Excel workbook to preview its accounting
          records before importing them into the database.
        </p>

        <button
          className="excel-primary-button"
          onClick={handlePreview}
          disabled={loading}
        >
          {loading ? (
            <Loader2 size={18} className="excel-spinner" />
          ) : (
            <Upload size={18} />
          )}
          {loading ? 'Please wait...' : 'Select Excel File'}
        </button>

        <span className="excel-supported-format">
          Supported format: .xlsx
        </span>
      </div>

      {error && (
        <div className="excel-message excel-error">
          <AlertTriangle size={20} />
          <span>{error}</span>
        </div>
      )}

      {preview && (
        <div className="excel-preview-card">
          <h2>Import Preview</h2>
          <p>Review the workbook information before importing.</p>

          <div className="excel-preview-grid">
            <div className="excel-preview-item">
              <span>Year</span>
              <strong>{preview.year ?? '-'}</strong>
            </div>

            <div className="excel-preview-item">
              <span>Month</span>
              <strong>{preview.month ?? '-'}</strong>
            </div>

            <div className="excel-preview-item">
              <span>Days found</span>
              <strong>{preview.days ?? 0}</strong>
            </div>

            <div className="excel-preview-item">
              <span>Income records</span>
              <strong>{preview.incomeCount ?? 0}</strong>
            </div>

            <div className="excel-preview-item">
              <span>Expense records</span>
              <strong>{preview.expenseCount ?? 0}</strong>
            </div>

            <div className="excel-preview-item">
              <span>Duplicate days</span>
              <strong>{preview.duplicateDays ?? 0}</strong>
            </div>
          </div>

          {(preview.warningCount ?? 0) > 0 && (
            <div className="excel-warning-section">
              <h3>
                <AlertTriangle size={18} />
                Import warnings ({preview.warningCount})
              </h3>

              <p>
                Some Excel values may be skipped or converted during import.
                Review the warnings below.
              </p>

              <ul>
                {(preview.warnings ?? []).map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            </div>
          )}

          {(preview.warningCount ?? 0) > (preview.warnings?.length ?? 0) && (
            <p className="excel-warning-note">
              Only the first {preview.warnings?.length ?? 0} warnings are shown.
            </p>
          )}

          {(preview.duplicateDays ?? 0) > 0 && (
            <p className="excel-warning-note">
              Days that already contain records will be skipped to protect
              your existing data.
            </p>
          )}

          <button
            className="excel-primary-button"
            onClick={handleImport}
            disabled={loading}
          >
            {loading ? (
              <Loader2 size={18} className="excel-spinner" />
            ) : (
              <Upload size={18} />
            )}
            {loading ? 'Importing...' : 'Confirm Import'}
          </button>
        </div>
      )}

      {result && (
        <div className="excel-message excel-success">
          <CheckCircle2 size={22} />
          <div>
            <h3>Import completed successfully!</h3>
            <p>Imported days: {result.importedDays}</p>
            <p>Imported income records: {result.importedIncome}</p>
            <p>Imported expense records: {result.importedExpenses}</p>
            <p>Skipped days: {result.skippedDays}</p>
          </div>
        </div>
      )}

      <div className="excel-export-notice">
  <div className="excel-export-header">
    <Download size={26} />
    <div>
      <h3>Export to Excel</h3>
      <p>
        Download your accounting records as an Excel workbook.
      </p>
    </div>
  </div>

  <div className="excel-export-controls">
    <div>
      <label htmlFor="export-year">Ethiopian Year</label>
      <input
        id="export-year"
        type="number"
        min="1900"
        max="9999"
        value={exportYear}
        onChange={(event) => setExportYear(Number(event.target.value))}
      />
    </div>

    <div>
      <label htmlFor="export-month">Ethiopian Month</label>
      <select
        id="export-month"
        value={exportMonth}
        onChange={(event) => setExportMonth(Number(event.target.value))}
      >
        {[
          'Meskerem',
          'Tikimt',
          'Hidar',
          'Tahsas',
          'Tir',
          'Yekatit',
          'Megabit',
          'Miyazya',
          'Ginbot',
          'Sene',
          'Hamle',
          'Nehase',
          'Pagume'
        ].map((month, index) => (
          <option key={month} value={index + 1}>
            {month}
          </option>
        ))}
      </select>
    </div>
  </div>

  <button
    className="excel-primary-button"
    onClick={handleExport}
    disabled={exportLoading || exportYear < 1900 || exportMonth < 1 || exportMonth > 13}
  >
    {exportLoading ? (
      <Loader2 size={18} className="excel-spinner" />
    ) : (
      <Download size={18} />
    )}
    {exportLoading ? 'Exporting...' : 'Export Excel Workbook'}
  </button>

  {exportMessage && (
    <p className="excel-export-message">{exportMessage}</p>
  )}
</div>
    </div>
  )
}

export default ExcelImportExport
