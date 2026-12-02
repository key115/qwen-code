package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.ArgumentPreparedStatementSetter;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.PreparedStatementSetter;
import org.springframework.jdbc.core.RowMapper;

import javax.sql.DataSource;

import java.sql.ParameterMetaData;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.sql.Types;
import java.util.Map;

/** Preserves byte-exact schema identities at the JDBC map boundary.
 * JDBC のマップ変換境界で、スキーマの識別子がバイト単位で完全に一致するようにする。
 */
public class ManagedSchemaJdbcTemplate extends JdbcTemplate {
    public ManagedSchemaJdbcTemplate(DataSource source) {
        super(source);
    }

    /**
     * Renders a text identity comparable with a binary column. MySQL coerces
     * the non-binary operand of a binary comparison to bytes itself; H2
     * refuses VARCHAR = VARBINARY outright, so the text is converted to its
     * exact UTF-8 bytes there. Only the binary column's index stays usable:
     * a binary value probing a VARCHAR index drops that column from the
     * lookup, so such a join must convert the binary side to text instead.
     *
     * テキストの識別子をバイナリ列と比較できる形にする。MySQL はバイナリ比較の非バイナリ側を自動的に
     * バイト列へ変換するが、H2 は VARCHAR と VARBINARY の等値比較を拒否するため、この側でテキストを
     * 正確な UTF-8 バイト列に変換する。この形で利用できるインデックスはバイナリ列側だけである。
     * バイナリ値で VARCHAR のインデックスを検索するとその列が検索キーに使われなくなるため、
     * 該当する結合では逆にバイナリ側をテキストに変換する。
     */
    public static String binaryIdentity(String expression, boolean h2) {
        return h2 ? "STRINGTOUTF8(" + expression + ")" : expression;
    }

    @Override
    protected RowMapper<Map<String, Object>> getColumnMapRowMapper() {
        return (row, index) -> ManagedSchemaRows.read(row);
    }

    @Override
    protected <T> RowMapper<T> getSingleColumnRowMapper(Class<T> requiredType) {
        if (requiredType == Timestamp.class) {
            return (row, index) -> requiredType.cast(ManagedSchemaTime.timestamp(row, 1));
        }
        return super.getSingleColumnRowMapper(requiredType);
    }

    @Override
    protected PreparedStatementSetter newArgPreparedStatementSetter(Object[] arguments) {
        return new ArgumentPreparedStatementSetter(arguments) {
            private ParameterMetaData parameters;
            private Boolean h2;

            @Override
            protected void doSetValue(PreparedStatement statement, int index, Object value)
                    throws SQLException {
                if (value instanceof Timestamp timestamp) {
                    super.doSetValue(statement, index, timestamp.getTime());
                    return;
                }
                if (value instanceof String text) {
                    byte[] utf8 = ManagedSchemaKeys.identity(text);
                    if (h2 == null) {
                        h2 =
                                "H2"
                                        .equals(
                                                statement
                                                        .getConnection()
                                                        .getMetaData()
                                                        .getDatabaseProductName());
                    }
                    // H2 does not implement MySQL's contextual string-to-binary coercion.
                    // H2 は、比較の文脈に応じて文字列をバイナリに変換する MySQL の動作を実装していない。
                    if (h2) {
                        if (parameters == null) {
                            parameters = statement.getParameterMetaData();
                        }
                        int type = parameters.getParameterType(index);
                        if (type == Types.BINARY
                                || type == Types.VARBINARY
                                || type == Types.LONGVARBINARY) {
                            super.doSetValue(statement, index, utf8);
                            return;
                        }
                    }
                }
                super.doSetValue(statement, index, value);
            }
        };
    }
}
