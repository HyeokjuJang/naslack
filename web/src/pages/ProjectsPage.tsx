import { useParams } from 'react-router-dom'
import { ProjectList } from './projects/ProjectList'
import { ProjectView } from './projects/ProjectView'

/** /projects (목록) · /projects/:id (보드/목록, ?task=<id> 로 작업 상세) */
export default function ProjectsPage() {
  const { id } = useParams()
  return id ? <ProjectView key={id} projectId={id} /> : <ProjectList />
}
